import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type firebase from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import { getFirestoreDb } from "../services/firebase";
import type { GeminiUsageRecord, VerificationLlm } from "../services/gemini";
import { isInsideUniversitiMalaya } from "../services/geofence";
import type { NearestSafeSpot } from "../services/safeSpots";
import type { DownloadedReportMedia } from "../services/storage";
import { extractFrames, probeVideo } from "../services/video";
import { HAZARD_ENUM, VERIFICATION_CONFIG, type HazardTag } from "../verification/config";
import {
  buildBaseTimeline,
  formatMalaysiaYear,
  formatReportNumber,
  type FloodReportRecord,
  type TimelineStep,
} from "../verification/reportUpdates";
import type { VerificationRunAudit } from "../verification/repository";

export type DisputeStatus = "open" | "overturned" | "upheld" | "dismissed";
export type DisputeResolutionAction = "approve" | "reject" | "dismiss";

export interface DisputeRecord {
  report_id: string;
  uid: string;
  reason: string;
  note: string;
  status: DisputeStatus;
  created_at: Timestamp | null;
  resolution?: DisputeResolutionAction | null;
  reviewed_by?: string | null;
  review_note?: string | null;
  resolved_at?: Timestamp | null;
  updated_at?: Timestamp | null;
}

export interface DisputeWithReport {
  dispute: DisputeRecord;
  report: FloodReportRecord | null;
}

export interface DisputeCommitInput {
  reportId: string;
  uid: string;
  action: DisputeResolutionAction;
  reviewerName: string;
  reviewNote: string | null;
  confidenceScore?: number;
  overview?: string;
  detectedHazards?: HazardTag[];
  modelVersion?: string;
  rejectionReason?: string;
  nearestSafeSpot?: NearestSafeSpot | null;
  actorRole: "ai" | "admin";
  force?: boolean;
  nowDate: Date;
  audit?: VerificationRunAudit | null;
}

export type DisputeCommitResult =
  | {
      status: "committed";
      disputeStatus: DisputeStatus;
      reportStatus: string | null;
      reportNumber: string | null;
    }
  | { status: "not_found" }
  | { status: "already_resolved"; currentStatus: DisputeStatus };

export interface DisputeRepository {
  listDisputes(limit?: number): Promise<DisputeWithReport[]>;
  getReportWithDisputes(reportId: string): Promise<{
    report: FloodReportRecord | null;
    disputes: DisputeRecord[];
  }>;
  getDispute(reportId: string, uid: string): Promise<DisputeWithReport | null>;
  commitDisputeResolution(
    input: DisputeCommitInput
  ): Promise<DisputeCommitResult>;
}

const VALID_DISPUTE_STATUSES = new Set<string>([
  "open",
  "overturned",
  "upheld",
  "dismissed",
]);
const VALID_HAZARDS = new Set<string>(HAZARD_ENUM);

export function normalizeDisputeStatus(raw: unknown): DisputeStatus {
  if (typeof raw === "string" && VALID_DISPUTE_STATUSES.has(raw)) {
    return raw as DisputeStatus;
  }
  return "open";
}

function mapDocToDisputeRecord(
  reportId: string,
  uid: string,
  data: Record<string, unknown>
): DisputeRecord {
  return {
    report_id: reportId,
    uid: typeof data.uid === "string" ? data.uid : uid,
    reason: typeof data.reason === "string" ? data.reason : "false_rejection_appeal",
    note: typeof data.note === "string" ? data.note : "",
    status: normalizeDisputeStatus(data.status),
    created_at: data.created_at instanceof Timestamp ? data.created_at : null,
    resolution:
      data.resolution === "approve" ||
      data.resolution === "reject" ||
      data.resolution === "dismiss"
        ? data.resolution
        : null,
    reviewed_by: typeof data.reviewed_by === "string" ? data.reviewed_by : null,
    review_note: typeof data.review_note === "string" ? data.review_note : null,
    resolved_at: data.resolved_at instanceof Timestamp ? data.resolved_at : null,
    updated_at: data.updated_at instanceof Timestamp ? data.updated_at : null,
  };
}

export function actionToDisputeStatus(
  action: DisputeResolutionAction
): DisputeStatus {
  if (action === "approve") return "overturned";
  if (action === "reject") return "upheld";
  return "dismissed";
}

export function buildDisputeDocUpdate(params: {
  action: DisputeResolutionAction;
  reviewerName: string;
  reviewNote: string | null;
  now: Timestamp;
}) {
  return {
    status: actionToDisputeStatus(params.action),
    resolution: params.action,
    reviewed_by: params.reviewerName,
    review_note: params.reviewNote,
    resolved_at: params.now,
    updated_at: params.now,
  };
}

export function buildDisputeApprovedReportUpdate(input: {
  report: FloodReportRecord;
  reportNumber: string;
  confidenceScore: number;
  overview: string;
  detectedHazards: HazardTag[];
  modelVersion: string;
  nearestSafeSpot: NearestSafeSpot;
  reviewerName: string;
  actorRole: "ai" | "admin";
  now: Timestamp;
}) {
  const { report, now } = input;
  const baseTimeline = buildBaseTimeline(report, now);
  const step: TimelineStep = {
    step: baseTimeline.length + 1,
    status: "verified",
    title: input.actorRole === "ai" ? "Appeal Approved by AI" : "Appeal Approved",
    note: input.overview,
    actor_name: input.reviewerName,
    actor_role: input.actorRole,
    timestamp: now,
  };

  return {
    report_number: report.report_number || input.reportNumber,
    status: "verified",
    public_visible: true,
    confidence_score: input.confidenceScore,
    verification: {
      verified: true,
      overview: input.overview,
      confidence_score: input.confidenceScore,
      detected_hazards: input.detectedHazards,
      verified_at: now,
      model_version: input.modelVersion,
      rejection_reason: null,
    },
    nearest_safe_spot: {
      spot_id: input.nearestSafeSpot.spot_id,
      name: input.nearestSafeSpot.name,
      latitude: input.nearestSafeSpot.latitude,
      longitude: input.nearestSafeSpot.longitude,
      distance_meters: input.nearestSafeSpot.distance_meters,
      walking_minutes: input.nearestSafeSpot.walking_minutes,
      directions_note: input.nearestSafeSpot.directions_note,
    },
    latest_update: {
      report_id: report.id,
      update_number: 1,
      updated_by_name: report.reporter_name || "Reporter",
      updated_by_role: "reporter",
      status: "verified",
      message: "Report verified following appeal review.",
      photo_url: report.photo_url ?? null,
      updated_at: now,
    },
    timeline: [...baseTimeline, step],
    updated_at: now,
  };
}

export function buildDisputeDeniedReportUpdate(input: {
  report: FloodReportRecord;
  confidenceScore?: number;
  overview?: string;
  modelVersion?: string;
  rejectionReason: string;
  reviewerName: string;
  actorRole: "ai" | "admin";
  now: Timestamp;
}) {
  const { report, now } = input;
  const baseTimeline = buildBaseTimeline(report, now);
  const step: TimelineStep = {
    step: baseTimeline.length + 1,
    status: "rejected",
    title: input.actorRole === "ai" ? "Appeal Denied by AI" : "Appeal Denied",
    note: input.rejectionReason,
    actor_name: input.reviewerName,
    actor_role: input.actorRole,
    timestamp: now,
  };

  const payload: Record<string, unknown> = {
    status: "rejected",
    public_visible: false,
    timeline: [...baseTimeline, step],
    updated_at: now,
  };

  if (
    input.confidenceScore !== undefined &&
    input.overview !== undefined &&
    input.modelVersion !== undefined
  ) {
    payload.confidence_score = input.confidenceScore;
    payload.verification = {
      verified: false,
      overview: input.overview,
      confidence_score: input.confidenceScore,
      detected_hazards: [] as HazardTag[],
      verified_at: now,
      model_version: input.modelVersion,
      rejection_reason: input.rejectionReason,
    };
  }

  return payload;
}

export class FirestoreDisputeRepository implements DisputeRepository {
  private readonly db: firebase.firestore.Firestore;

  constructor(db = getFirestoreDb()) {
    this.db = db;
  }

  async listDisputes(limit = 50): Promise<DisputeWithReport[]> {
    const snap = await this.db.collectionGroup("disputes").limit(limit).get();
    const items: Array<{ reportId: string; dispute: DisputeRecord }> = [];
    const parentRefs = new Map<string, firebase.firestore.DocumentReference>();

    for (const doc of snap.docs) {
      const parentDoc = doc.ref.parent.parent;
      if (!parentDoc) {
        continue;
      }
      const reportId = parentDoc.id;
      items.push({
        reportId,
        dispute: mapDocToDisputeRecord(
          reportId,
          doc.id,
          doc.data() as Record<string, unknown>
        ),
      });
      if (!parentRefs.has(reportId)) {
        parentRefs.set(reportId, parentDoc);
      }
    }

    const reportMap = new Map<string, FloodReportRecord>();
    if (parentRefs.size > 0) {
      const snaps = await this.db.getAll(...Array.from(parentRefs.values()));
      for (const rSnap of snaps) {
        if (rSnap.exists) {
          const data = rSnap.data() as FloodReportRecord;
          reportMap.set(rSnap.id, { ...data, id: data.id || rSnap.id });
        }
      }
    }

    const combined: DisputeWithReport[] = items.map((item) => ({
      dispute: item.dispute,
      report: reportMap.get(item.reportId) ?? null,
    }));

    combined.sort((a, b) => {
      const aMs = a.dispute.created_at?.toMillis?.() ?? 0;
      const bMs = b.dispute.created_at?.toMillis?.() ?? 0;
      return bMs - aMs;
    });

    return combined;
  }

  async getReportWithDisputes(reportId: string): Promise<{
    report: FloodReportRecord | null;
    disputes: DisputeRecord[];
  }> {
    const reportRef = this.db.collection("flood_reports").doc(reportId);
    const [reportSnap, disputesSnap] = await Promise.all([
      reportRef.get(),
      reportRef.collection("disputes").get(),
    ]);

    if (!reportSnap.exists) {
      return { report: null, disputes: [] };
    }

    const reportData = reportSnap.data() as FloodReportRecord;
    const disputes = disputesSnap.docs.map((doc) =>
      mapDocToDisputeRecord(
        reportId,
        doc.id,
        doc.data() as Record<string, unknown>
      )
    );

    disputes.sort((a, b) => {
      const aMs = a.created_at?.toMillis?.() ?? 0;
      const bMs = b.created_at?.toMillis?.() ?? 0;
      return bMs - aMs;
    });

    return {
      report: { ...reportData, id: reportData.id || reportSnap.id },
      disputes,
    };
  }

  async getDispute(
    reportId: string,
    uid: string
  ): Promise<DisputeWithReport | null> {
    const reportRef = this.db.collection("flood_reports").doc(reportId);
    const disputeRef = reportRef.collection("disputes").doc(uid);
    const [reportSnap, disputeSnap] = await Promise.all([
      reportRef.get(),
      disputeRef.get(),
    ]);

    if (!reportSnap.exists || !disputeSnap.exists) {
      return null;
    }

    const reportData = reportSnap.data() as FloodReportRecord;
    return {
      dispute: mapDocToDisputeRecord(
        reportId,
        disputeSnap.id,
        disputeSnap.data() as Record<string, unknown>
      ),
      report: { ...reportData, id: reportData.id || reportSnap.id },
    };
  }

  async commitDisputeResolution(
    input: DisputeCommitInput
  ): Promise<DisputeCommitResult> {
    const reportRef = this.db.collection("flood_reports").doc(input.reportId);
    const disputeRef = reportRef.collection("disputes").doc(input.uid);
    const year = formatMalaysiaYear(input.nowDate);
    const counterRef = this.db
      .collection("counters")
      .doc(`flood_reports_${year}`);

    return this.db.runTransaction(async (tx) => {
      const reads = [tx.get(reportRef), tx.get(disputeRef)] as const;
      const [reportSnap, disputeSnap, counterSnap] =
        input.action === "approve"
          ? await Promise.all([...reads, tx.get(counterRef)])
          : [...(await Promise.all(reads)), null];

      if (!reportSnap.exists || !disputeSnap.exists) {
        return { status: "not_found" };
      }

      const disputeData = disputeSnap.data() as Record<string, unknown>;
      const currentStatus = normalizeDisputeStatus(disputeData.status);
      if (currentStatus !== "open" && !input.force) {
        return { status: "already_resolved", currentStatus };
      }

      const latestReport = {
        ...(reportSnap.data() as FloodReportRecord),
        id: reportSnap.id,
      };
      const nowTs = Timestamp.fromDate(input.nowDate);
      const disputeUpdate = buildDisputeDocUpdate({
        action: input.action,
        reviewerName: input.reviewerName,
        reviewNote: input.reviewNote,
        now: nowTs,
      });

      let reportNumber: string | null = latestReport.report_number ?? null;
      let reportStatus: string | null = latestReport.status ?? null;

      if (input.action === "approve") {
        if (!input.nearestSafeSpot) {
          throw new Error(
            "nearestSafeSpot is required when approving a flood report dispute."
          );
        }
        if (!reportNumber) {
          const prevSeq =
            (counterSnap?.data() as { last_number?: number } | undefined)
              ?.last_number ?? 0;
          const nextSeq = prevSeq + 1;
          reportNumber = formatReportNumber(year, nextSeq);
          tx.set(counterRef, { last_number: nextSeq }, { merge: true });
        }

        const reportUpdate = buildDisputeApprovedReportUpdate({
          report: latestReport,
          reportNumber,
          confidenceScore: input.confidenceScore ?? 0.9,
          overview:
            input.overview ??
            input.reviewNote ??
            "Flood hazard confirmed following appeal review.",
          detectedHazards: input.detectedHazards ?? ["floodwater"],
          modelVersion: input.modelVersion ?? "manual-dispute-review",
          nearestSafeSpot: input.nearestSafeSpot,
          reviewerName: input.reviewerName,
          actorRole: input.actorRole,
          now: nowTs,
        });

        tx.update(reportRef, reportUpdate);
        reportStatus = "verified";
      } else if (input.action === "reject") {
        const reportUpdate = buildDisputeDeniedReportUpdate({
          report: latestReport,
          confidenceScore: input.confidenceScore,
          overview: input.overview,
          modelVersion: input.modelVersion,
          rejectionReason:
            input.rejectionReason ??
            input.reviewNote ??
            "Rejection upheld following appeal review.",
          reviewerName: input.reviewerName,
          actorRole: input.actorRole,
          now: nowTs,
        });

        tx.update(reportRef, reportUpdate);
        reportStatus = "rejected";
      }

      tx.set(disputeRef, disputeUpdate, { merge: true });

      if (input.audit) {
        const runRef = this.db
          .collection("verification_runs")
          .doc(input.audit.run_id);
        tx.set(runRef, input.audit);
      }

      return {
        status: "committed",
        disputeStatus: disputeUpdate.status,
        reportStatus,
        reportNumber,
      };
    });
  }
}

export interface DisputeServiceDeps {
  repo: DisputeRepository;
  llm: VerificationLlm;
  media: {
    downloadReportMedia: (
      report: FloodReportRecord,
      workDir: string
    ) => Promise<DownloadedReportMedia>;
    probeVideo?: typeof probeVideo;
    extractFrames?: typeof extractFrames;
  };
  safeSpots: {
    findNearestSafeSpot: (
      latitude: number,
      longitude: number
    ) => Promise<NearestSafeSpot>;
  };
  now?: () => Date;
}

export interface ResolveDisputeOutcome {
  outcome:
    | "overturned"
    | "upheld"
    | "dismissed"
    | "not_found"
    | "already_resolved"
    | "invalid_input"
    | "error";
  report_id: string;
  uid: string;
  dispute_status?: DisputeStatus;
  report_status?: string | null;
  report_number?: string | null;
  nearest_safe_spot?: NearestSafeSpot | null;
  confidence_score?: number | null;
  rejection_reason?: string | null;
  current_status?: DisputeStatus;
  error?: string;
  dry_run?: boolean;
  preview_dispute_update?: Record<string, unknown>;
  preview_report_update?: Record<string, unknown> | null;
  gemini_usage?: GeminiUsageRecord | null;
}

export interface DisputeService {
  listDisputes(opts?: {
    status?: DisputeStatus | "all";
    limit?: number;
  }): Promise<DisputeWithReport[]>;
  getReportDisputes(reportId: string): Promise<{
    found: boolean;
    report: FloodReportRecord | null;
    disputes: DisputeRecord[];
  }>;
  resolveDispute(input: {
    reportId: string;
    uid: string;
    action: DisputeResolutionAction;
    reviewerName?: string;
    note?: string;
    detectedHazards?: string[];
    force?: boolean;
  }): Promise<ResolveDisputeOutcome>;
  recheckDispute(input: {
    reportId: string;
    uid: string;
    dryRun?: boolean;
    force?: boolean;
  }): Promise<ResolveDisputeOutcome>;
  recheckOpenDisputes(opts?: {
    dryRun?: boolean;
    limit?: number;
  }): Promise<{
    total_open: number;
    processed: number;
    counts: Record<string, number>;
    results: ResolveDisputeOutcome[];
  }>;
}

function sanitizeHazards(raw?: string[]): HazardTag[] {
  if (!Array.isArray(raw)) {
    return ["floodwater"];
  }
  const filtered = raw.filter(
    (item): item is HazardTag =>
      typeof item === "string" && VALID_HAZARDS.has(item)
  );
  return filtered.length > 0 ? Array.from(new Set(filtered)) : ["floodwater"];
}

function hasValidUmLocation(
  location?: FloodReportRecord["location"]
): { valid: true; lat: number; lng: number } | { valid: false } {
  const lat = location?.latitude;
  const lng = location?.longitude;
  if (typeof lat !== "number" || typeof lng !== "number") {
    return { valid: false };
  }
  try {
    return isInsideUniversitiMalaya(lat, lng)
      ? { valid: true, lat, lng }
      : { valid: false };
  } catch {
    return { valid: false };
  }
}

export function createDisputeService(deps: DisputeServiceDeps): DisputeService {
  const getNow = deps.now ?? (() => new Date());
  const probe = deps.media.probeVideo ?? probeVideo;
  const extract = deps.media.extractFrames ?? extractFrames;

  return {
    async listDisputes(opts) {
      const targetStatus = opts?.status ?? "open";
      const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
      const all = await deps.repo.listDisputes(limit);
      if (targetStatus === "all") {
        return all;
      }
      return all.filter((entry) => entry.dispute.status === targetStatus);
    },

    async getReportDisputes(reportId) {
      const { report, disputes } = await deps.repo.getReportWithDisputes(
        reportId
      );
      return {
        found: report !== null,
        report,
        disputes,
      };
    },

    async resolveDispute(input) {
      const existing = await deps.repo.getDispute(input.reportId, input.uid);
      if (!existing || !existing.report) {
        return {
          outcome: "not_found",
          report_id: input.reportId,
          uid: input.uid,
        };
      }

      if (existing.dispute.status !== "open" && !input.force) {
        return {
          outcome: "already_resolved",
          report_id: input.reportId,
          uid: input.uid,
          current_status: existing.dispute.status,
        };
      }

      const reviewerName = input.reviewerName?.trim() || "Campus Admin";
      const reviewNote = input.note?.trim() || null;

      let nearestSafeSpot: NearestSafeSpot | null = null;
      if (input.action === "approve") {
        const lat = existing.report.location?.latitude;
        const lng = existing.report.location?.longitude;
        if (
          typeof lat !== "number" ||
          typeof lng !== "number" ||
          !Number.isFinite(lat) ||
          !Number.isFinite(lng)
        ) {
          return {
            outcome: "invalid_input",
            report_id: input.reportId,
            uid: input.uid,
            error:
              "Cannot approve dispute: report is missing valid latitude/longitude coordinates.",
          };
        }
        nearestSafeSpot = await deps.safeSpots.findNearestSafeSpot(lat, lng);
      }

      const nowDate = getNow();
      const detectedHazards =
        input.action === "approve"
          ? sanitizeHazards(input.detectedHazards)
          : undefined;
      const rejectionReason =
        input.action === "reject"
          ? reviewNote || "Rejection upheld following manual appeal review."
          : undefined;

      const commitRes = await deps.repo.commitDisputeResolution({
        reportId: input.reportId,
        uid: input.uid,
        action: input.action,
        reviewerName,
        reviewNote,
        confidenceScore: input.action === "approve" ? 1.0 : undefined,
        overview:
          input.action === "approve"
            ? reviewNote || "Flood hazard confirmed following manual appeal review."
            : undefined,
        detectedHazards,
        modelVersion:
          input.action === "approve" ? "manual-dispute-review" : undefined,
        rejectionReason,
        nearestSafeSpot,
        actorRole: "admin",
        force: input.force,
        nowDate,
      });

      if (commitRes.status === "not_found") {
        return {
          outcome: "not_found",
          report_id: input.reportId,
          uid: input.uid,
        };
      }
      if (commitRes.status === "already_resolved") {
        return {
          outcome: "already_resolved",
          report_id: input.reportId,
          uid: input.uid,
          current_status: commitRes.currentStatus,
        };
      }

      return {
        outcome: commitRes.disputeStatus as "overturned" | "upheld" | "dismissed",
        report_id: input.reportId,
        uid: input.uid,
        dispute_status: commitRes.disputeStatus,
        report_status: commitRes.reportStatus,
        report_number: commitRes.reportNumber,
        nearest_safe_spot: nearestSafeSpot,
        rejection_reason: rejectionReason ?? null,
      };
    },

    async recheckDispute(input) {
      const existing = await deps.repo.getDispute(input.reportId, input.uid);
      if (!existing || !existing.report) {
        return {
          outcome: "not_found",
          report_id: input.reportId,
          uid: input.uid,
          dry_run: Boolean(input.dryRun),
        };
      }

      if (existing.dispute.status !== "open" && !input.force) {
        return {
          outcome: "already_resolved",
          report_id: input.reportId,
          uid: input.uid,
          current_status: existing.dispute.status,
          dry_run: Boolean(input.dryRun),
        };
      }

      const report = existing.report;
      const dispute = existing.dispute;
      const dryRun = Boolean(input.dryRun);
      const runId = crypto.randomUUID();
      const startedDate = getNow();
      const workDir = path.join(os.tmpdir(), `flood-dispute-${runId}`);

      try {
        const locCheck = hasValidUmLocation(report.location);
        let action: DisputeResolutionAction = "reject";
        let confidenceScore = 0.0;
        let overview = "Reported location is outside the Universiti Malaya campus zone.";
        let detectedHazards: HazardTag[] = [];
        let rejectionReason: string | null = overview;
        let modelVersion = "rule-engine-v1";
        let geminiUsage: GeminiUsageRecord | null = null;

        if (locCheck.valid) {
          const downloaded = await deps.media.downloadReportMedia(
            report,
            workDir
          );
          const frames: Buffer[] = [];
          if (downloaded.videoPath) {
            try {
              const probed = await probe(downloaded.videoPath);
              const extracted = await extract(
                downloaded.videoPath,
                3,
                path.join(workDir, "frames"),
                probed.duration_s
              );
              frames.push(...extracted);
            } catch {
              // vids that has failed liveness checking, def to photo
            }
          }

          const images: Buffer[] = [];
          if (downloaded.photo) {
            images.push(downloaded.photo);
          }
          for (const frame of frames) {
            if (images.length >= 4) {
              break;
            }
            images.push(frame);
          }

          if (images.length === 0) {
            action = "reject";
            confidenceScore = 0.0;
            overview = "No readable visual evidence available for appeal review.";
            rejectionReason = overview;
            modelVersion = "rule-engine-v1";
          } else {
            const tieRes = await deps.llm.tieBreak({
              images,
              report: {
                id: report.id,
                hazard_type: report.hazard_type,
                severity: report.severity,
                description: report.description,
                location_name: report.location?.location_name,
                questionnaire: report.questionnaire,
                appeal_reason: dispute.reason,
                appeal_note: dispute.note,
              },
              livenessSummary: {
                status: frames.length > 0 ? "appeal_frames_extracted" : "photo_only",
                soft_flags: [],
                motion_mean: null,
                min_photo_frame_hamming: null,
              },
              localSignalsSummary: {
                clsFlood: 0,
                clsVeto: 0,
                segScore: 0,
                localScore: report.confidence_score ?? 0,
                agree: false,
                clsVerdict: "dispute_recheck",
                segVerdict: "dispute_recheck",
              },
            });

            geminiUsage = tieRes.usage;
            modelVersion = VERIFICATION_CONFIG.tieBreakerModel;
            if (tieRes.is_genuine_flood) {
              action = "approve";
              confidenceScore = Number(tieRes.confidence.toFixed(2));
              overview = tieRes.overview;
              detectedHazards =
                tieRes.detected_hazards.length > 0
                  ? tieRes.detected_hazards
                  : ["floodwater"];
              rejectionReason = null;
            } else {
              action = "reject";
              confidenceScore = Number((1 - tieRes.confidence).toFixed(2));
              overview = tieRes.overview;
              detectedHazards = [];
              rejectionReason =
                tieRes.rejection_reason ??
                "Appeal denied: no genuine outdoor flood hazard confirmed.";
            }
          }
        }

        const nearestSafeSpot =
          action === "approve" && locCheck.valid
            ? await deps.safeSpots.findNearestSafeSpot(locCheck.lat, locCheck.lng)
            : null;
        const finishedDate = getNow();
        const reviewerName = "AI Appeal Review";

        if (dryRun) {
          const nowTs = Timestamp.fromDate(finishedDate);
          const year = formatMalaysiaYear(finishedDate);
          const previewReportNumber =
            report.report_number || formatReportNumber(year, 0);
          const previewDispute = buildDisputeDocUpdate({
            action,
            reviewerName,
            reviewNote: action === "approve" ? overview : rejectionReason,
            now: nowTs,
          });
          const previewReport =
            action === "approve"
              ? buildDisputeApprovedReportUpdate({
                  report,
                  reportNumber: previewReportNumber,
                  confidenceScore,
                  overview,
                  detectedHazards,
                  modelVersion,
                  nearestSafeSpot: nearestSafeSpot!,
                  reviewerName,
                  actorRole: "ai",
                  now: nowTs,
                })
              : buildDisputeDeniedReportUpdate({
                  report,
                  confidenceScore,
                  overview,
                  modelVersion,
                  rejectionReason:
                    rejectionReason ?? "Appeal denied by AI review.",
                  reviewerName,
                  actorRole: "ai",
                  now: nowTs,
                });

          return {
            outcome: previewDispute.status as "overturned" | "upheld",
            report_id: input.reportId,
            uid: input.uid,
            dispute_status: previewDispute.status,
            report_status: action === "approve" ? "verified" : "rejected",
            report_number: action === "approve" ? previewReportNumber : null,
            nearest_safe_spot: nearestSafeSpot,
            confidence_score: confidenceScore,
            rejection_reason: rejectionReason,
            dry_run: true,
            preview_dispute_update: previewDispute,
            preview_report_update: previewReport,
            gemini_usage: geminiUsage,
          };
        }

        const audit: VerificationRunAudit = {
          run_id: runId,
          report_id: input.reportId,
          source: "api",
          dry_run: false,
          started_at: Timestamp.fromDate(startedDate),
          finished_at: Timestamp.fromDate(finishedDate),
          outcome: action === "approve" ? "verified" : "rejected",
          decided_by:
            modelVersion === "rule-engine-v1" ? "rule" : "gemini_tiebreaker",
          confidence_score: confidenceScore,
          escalation_reasons: ["dispute_appeal_recheck"],
          signals: null,
          liveness: null,
          gemini_calls: geminiUsage ? [geminiUsage] : [],
          error_message: null,
          thresholds: {
            tieBreakerModel: VERIFICATION_CONFIG.tieBreakerModel,
          },
        };

        const commitRes = await deps.repo.commitDisputeResolution({
          reportId: input.reportId,
          uid: input.uid,
          action,
          reviewerName,
          reviewNote: action === "approve" ? overview : rejectionReason,
          confidenceScore,
          overview,
          detectedHazards,
          modelVersion,
          rejectionReason: rejectionReason ?? undefined,
          nearestSafeSpot,
          actorRole: "ai",
          force: input.force,
          nowDate: finishedDate,
          audit,
        });

        if (commitRes.status === "not_found") {
          return {
            outcome: "not_found",
            report_id: input.reportId,
            uid: input.uid,
            dry_run: false,
          };
        }
        if (commitRes.status === "already_resolved") {
          return {
            outcome: "already_resolved",
            report_id: input.reportId,
            uid: input.uid,
            current_status: commitRes.currentStatus,
            dry_run: false,
          };
        }

        return {
          outcome: commitRes.disputeStatus as "overturned" | "upheld",
          report_id: input.reportId,
          uid: input.uid,
          dispute_status: commitRes.disputeStatus,
          report_status: commitRes.reportStatus,
          report_number: commitRes.reportNumber,
          nearest_safe_spot: nearestSafeSpot,
          confidence_score: confidenceScore,
          rejection_reason: rejectionReason,
          dry_run: false,
          gemini_usage: geminiUsage,
        };
      } catch (err: unknown) {
        return {
          outcome: "error",
          report_id: input.reportId,
          uid: input.uid,
          error: err instanceof Error ? err.message : String(err),
          dry_run: dryRun,
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },

    async recheckOpenDisputes(opts) {
      const openDisputes = await this.listDisputes({
        status: "open",
        limit: opts?.limit ?? 20,
      });
      const results: ResolveDisputeOutcome[] = [];
      const counts: Record<string, number> = {
        overturned: 0,
        upheld: 0,
        error: 0,
      };

      for (const item of openDisputes) {
        const res = await this.recheckDispute({
          reportId: item.dispute.report_id,
          uid: item.dispute.uid,
          dryRun: opts?.dryRun,
        });
        results.push(res);
        counts[res.outcome] = (counts[res.outcome] ?? 0) + 1;
      }

      return {
        total_open: openDisputes.length,
        processed: results.length,
        counts,
        results,
      };
    },
  };
}
