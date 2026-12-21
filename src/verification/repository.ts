import type firebase from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import { getFirestoreDb } from "../services/firebase";
import type { GeminiUsageRecord } from "../services/gemini";
import type { NearestSafeSpot } from "../services/safeSpots";
import type { LivenessAssessment } from "../services/video";
import { VERIFICATION_CONFIG, type HazardTag } from "./config";
import type { AggregatedSignals } from "./decision";
import { buildRejectedUpdate, buildVerifiedUpdate, formatMalaysiaYear, formatReportNumber, type FloodReportRecord } from "./reportUpdates";

export type TriggerSource = "cron" | "api";

export type ClaimResult =
  | { status: "claimed"; report: FloodReportRecord }
  | { status: "not_found" }
  | { status: "dismissed"; currentStatus: string | undefined }
  | { status: "busy" }
  | { status: "skipped_max_attempts" };

export type DryRunLookupResult =
  | { status: "found"; report: FloodReportRecord }
  | { status: "not_found" }
  | { status: "dismissed"; currentStatus: string | undefined };

export interface VerificationRunAudit {
  run_id: string;
  report_id: string;
  source: TriggerSource;
  dry_run: boolean;
  started_at: Timestamp;
  finished_at: Timestamp;
  outcome: "verified" | "rejected" | "error";
  decided_by: "rule" | "local_ensemble" | "gemini_tiebreaker" | null;
  confidence_score: number | null;
  escalation_reasons: string[];
  signals: AggregatedSignals | null;
  liveness: Omit<LivenessAssessment, "frames"> | null;
  gemini_calls: GeminiUsageRecord[];
  error_message: string | null;
  thresholds: Record<string, number | string>;
}

export interface CommitVerificationInput {
  reportId: string;
  runId: string;
  verified: boolean;
  confidenceScore: number;
  overview: string;
  detectedHazards: HazardTag[];
  modelVersion: string;
  rejectionReason: string | null;
  nearestSafeSpot: NearestSafeSpot | null;
  nowDate: Date;
  audit: VerificationRunAudit;
}

export interface CommitVerificationResult {
  reportNumber: string | null;
}

export interface VerificationRepository {
  fetchPendingReports(limit?: number): Promise<FloodReportRecord[]>;
  getReportForDryRun(reportId: string): Promise<DryRunLookupResult>;
  claim(reportId: string, runId: string, source: TriggerSource): Promise<ClaimResult>;
  commit(input: CommitVerificationInput): Promise<CommitVerificationResult>;
  releaseWithError(reportId: string, runId: string, errorMessage: string): Promise<void>;
  writeRun(audit: VerificationRunAudit): Promise<void>;
}

export class FirestoreVerificationRepository implements VerificationRepository {
  private readonly db: firebase.firestore.Firestore;

  constructor(db = getFirestoreDb()) {
    this.db = db;
  }

  async fetchPendingReports(limit = VERIFICATION_CONFIG.batchLimit): Promise<FloodReportRecord[]> {
    const snap = await this.db.collection("flood_reports").where("status", "==", "pending_verification").limit(limit).get();
    const reports: FloodReportRecord[] = snap.docs.map((doc) => ({ ...(doc.data() as FloodReportRecord), id: (doc.data() as FloodReportRecord).id || doc.id }));
    // sort by created_at asc, fallbck to 0 if created_at is missing or invalid
    return reports.sort((a, b) => (a.created_at?.toMillis?.() ?? 0) - (b.created_at?.toMillis?.() ?? 0));
  }

  async getReportForDryRun(reportId: string): Promise<DryRunLookupResult> {
    const snap = await this.db.collection("flood_reports").doc(reportId).get();
    if (!snap.exists) return { status: "not_found" };
    const data = snap.data() as FloodReportRecord;
    if (data.status !== "pending_verification") return { status: "dismissed", currentStatus: data.status };
    return { status: "found", report: { ...data, id: data.id || snap.id } };
  }

  async claim(reportId: string, runId: string, source: TriggerSource): Promise<ClaimResult> {
    const reportRef = this.db.collection("flood_reports").doc(reportId);
    const jobRef = this.db.collection("verification_jobs").doc(reportId);

    return this.db.runTransaction(async (tx) => {
      const [reportSnap, jobSnap] = await Promise.all([tx.get(reportRef), tx.get(jobRef)]);
      if (!reportSnap.exists) return { status: "not_found" };

      const data = reportSnap.data() as FloodReportRecord;
      if (data.status !== "pending_verification") return { status: "dismissed", currentStatus: data.status };

      const nowMs = Date.now();
      const nowTs = Timestamp.fromMillis(nowMs);
      const jobData = jobSnap.exists ? (jobSnap.data() as { expires_at?: Timestamp; attempts?: number; last_error?: string | null }) : null;
      if ((jobData?.expires_at?.toMillis?.() ?? 0) > nowMs) return { status: "busy" };

      const prevAttempts = jobData?.attempts ?? 0;
      if (source === "cron" && prevAttempts >= VERIFICATION_CONFIG.maxAutoAttempts) return { status: "skipped_max_attempts" };

      tx.set(jobRef, { run_id: runId, locked_at: nowTs, expires_at: Timestamp.fromMillis(nowMs + VERIFICATION_CONFIG.jobLockTtlMs), source, attempts: prevAttempts + 1, last_error: jobData?.last_error ?? null, last_attempt_at: nowTs });
      return { status: "claimed", report: { ...data, id: data.id || reportSnap.id } };
    });
  }

  async commit(input: CommitVerificationInput): Promise<CommitVerificationResult> {
    const reportRef = this.db.collection("flood_reports").doc(input.reportId);
    const jobRef = this.db.collection("verification_jobs").doc(input.reportId);
    const runRef = this.db.collection("verification_runs").doc(input.runId);
    const year = formatMalaysiaYear(input.nowDate);
    const counterRef = this.db.collection("counters").doc(`flood_reports_${year}`);

    return this.db.runTransaction(async (tx) => {
      const reads = [tx.get(reportRef), tx.get(jobRef)] as const;
      const [reportSnap, jobSnap, counterSnap] = input.verified ? await Promise.all([...reads, tx.get(counterRef)]) : [...(await Promise.all(reads)), null];

      if (!reportSnap.exists) throw new Error(`Report "${input.reportId}" disappeared before commit.`);
      const latestReport = { ...(reportSnap.data() as FloodReportRecord), id: reportSnap.id };
      if (latestReport.status !== "pending_verification") throw new Error(`Report "${input.reportId}" status changed to "${latestReport.status}" before commit.`);
      if (!jobSnap.exists || (jobSnap.data() as { run_id?: string } | undefined)?.run_id !== input.runId) throw new Error(`Verification lock mismatch for "${input.reportId}" (run_id=${input.runId}).`);

      const nowTs = Timestamp.fromDate(input.nowDate);
      let reportNumber: string | null = null;

      if (input.verified) {
        if (!input.nearestSafeSpot) throw new Error("nearestSafeSpot is required when committing a verified report.");
        const nextSeq = ((counterSnap?.data() as { last_number?: number } | undefined)?.last_number ?? 0) + 1;
        reportNumber = formatReportNumber(year, nextSeq);
        tx.set(counterRef, { last_number: nextSeq }, { merge: true });
        tx.update(reportRef, buildVerifiedUpdate({ report: latestReport, reportNumber, confidenceScore: input.confidenceScore, overview: input.overview, detectedHazards: input.detectedHazards, modelVersion: input.modelVersion, nearestSafeSpot: input.nearestSafeSpot, now: nowTs }));
      } else {
        tx.update(reportRef, buildRejectedUpdate({ report: latestReport, confidenceScore: input.confidenceScore, overview: input.overview, modelVersion: input.modelVersion, rejectionReason: input.rejectionReason ?? "No hazard detected in submitted media.", now: nowTs }));
      }

      tx.delete(jobRef);
      tx.set(runRef, input.audit);
      return { reportNumber };
    });
  }

  async releaseWithError(reportId: string, runId: string, errorMessage: string): Promise<void> {
    const jobRef = this.db.collection("verification_jobs").doc(reportId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(jobRef);
      if (!snap.exists || (snap.data() as { run_id?: string }).run_id !== runId) return;
      tx.update(jobRef, { expires_at: Timestamp.fromMillis(0), last_error: errorMessage, last_attempt_at: Timestamp.now() });
    });
  }

  async writeRun(audit: VerificationRunAudit): Promise<void> {
    await this.db.collection("verification_runs").doc(audit.run_id).set(audit);
  }
}
