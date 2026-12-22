import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { Timestamp } from "firebase-admin/firestore";
import type { GeminiUsageRecord, VerificationLlm } from "../services/gemini";
import type { ImageSignals } from "../services/ml";
import type { NearestSafeSpot } from "../services/safeSpots";
import type { DownloadedReportMedia } from "../services/storage";
import type { LivenessAssessment } from "../services/video";
import { VERIFICATION_CONFIG, type HazardTag } from "./config";
import { aggregateSignals, checkPreMediaRules, decide, isFloodHazardType, type AggregatedSignals, type DecisionResult } from "./decision";
import { buildRejectedUpdate, buildVerifiedUpdate, formatMalaysiaYear, formatReportNumber, type FloodReportRecord } from "./reportUpdates";
import type { TriggerSource, VerificationRepository, VerificationRunAudit } from "./repository";

export interface VerificationEngineDeps {
  repo: VerificationRepository;
  llm: VerificationLlm;
  media: {
    downloadReportMedia: (report: FloodReportRecord, workDir: string) => Promise<DownloadedReportMedia>;
    assessLiveness: (input: { videoPath?: string; photoBuffer?: Buffer; reportCreatedAt?: Date; workDir?: string }) => Promise<LivenessAssessment>;
  };
  ml: { analyzeImageSignals: (buffer: Buffer) => Promise<ImageSignals> };
  safeSpots: { findNearestSafeSpot: (latitude: number, longitude: number) => Promise<NearestSafeSpot> };
  now?: () => Date;
}

export interface VerifyReportResult {
  report_id: string;
  outcome: "verified" | "rejected" | "dismissed" | "busy" | "not_found" | "skipped_max_attempts" | "error";
  decided_by: "rule" | "local_ensemble" | "gemini_tiebreaker" | null;
  confidence_score: number | null;
  report_number?: string | null;
  rejection_reason?: string | null;
  current_status?: string;
  error?: string;
  dry_run: boolean;
  preview_update?: Record<string, unknown>;
}

export interface VerificationEngine {
  verifyReport(reportId: string, opts: { source: TriggerSource; dryRun?: boolean }): Promise<VerifyReportResult>;
  runPendingBatch(opts: { source: TriggerSource; dryRun?: boolean }): Promise<{ total_found: number; processed: number; counts: Record<string, number>; results: VerifyReportResult[] }>;
}

function selectTieBreakerImages(photo: Buffer | undefined, frames: Buffer[]): Buffer[] {
  const selected: Buffer[] = photo ? [photo] : [];
  if (frames.length > 0) {
    for (const idx of new Set([0, Math.floor(frames.length / 2), frames.length - 1])) {
      if (selected.length >= 4) break;
      selected.push(frames[idx]);
    }
  }
  return selected.slice(0, 4);
}

function buildTemplateNarrative(params: { verified: boolean; confidenceScore: number; rejectionReason: string | null; locationName?: string }): { overview: string; detectedHazards: HazardTag[]; rejectionReason: string | null } {
  if (params.verified) {
    return {
      overview: `Floodwater detected near ${params.locationName || "Universiti Malaya campus"} (${Math.round(params.confidenceScore * 100)}% confidence). Exercise caution and reroute.`,
      detectedHazards: ["floodwater"],
      rejectionReason: null,
    };
  }
  const reason = params.rejectionReason || "No hazard detected in submitted media.";
  return { overview: reason.slice(0, 160), detectedHazards: [], rejectionReason: reason };
}

const stripFrames = (l: LivenessAssessment | null) =>
  l ? { status: l.status, hard_fail_code: l.hard_fail_code, soft_flags: l.soft_flags, duration_s: l.duration_s, width: l.width, height: l.height, frame_count: l.frame_count, motion_mean: l.motion_mean, min_photo_frame_hamming: l.min_photo_frame_hamming, creation_time: l.creation_time } : null;

const thresholdSnapshot = (): Record<string, number | string> => ({
  segCoverageMin: VERIFICATION_CONFIG.segCoverageMin,
  clsFloodWeight: VERIFICATION_CONFIG.clsFloodWeight,
  segScoreWeight: VERIFICATION_CONFIG.segScoreWeight,
  clsVerdictThreshold: VERIFICATION_CONFIG.clsVerdictThreshold,
  segVerdictThreshold: VERIFICATION_CONFIG.segVerdictThreshold,
  clsHighConfidence: VERIFICATION_CONFIG.clsHighConfidence,
  segHighConfidence: VERIFICATION_CONFIG.segHighConfidence,
  staticMotionThreshold: VERIFICATION_CONFIG.staticMotionThreshold,
  maxPhotoFrameHamming: VERIFICATION_CONFIG.maxPhotoFrameHamming,
  tieBreakerModel: VERIFICATION_CONFIG.tieBreakerModel,
  summaryModel: VERIFICATION_CONFIG.summaryModel,
});

export function createVerificationEngine(deps: VerificationEngineDeps): VerificationEngine {
  const getNow = deps.now ?? (() => new Date());

  // to avoid race cond, promise queue
  let queueTail: Promise<void> = Promise.resolve();
  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = queueTail;
    let release!: () => void;
    queueTail = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function verifyReportUnlocked(reportId: string, opts: { source: TriggerSource; dryRun?: boolean }): Promise<VerifyReportResult> {
    const dryRun = Boolean(opts.dryRun);
    const runId = crypto.randomUUID();
    const startedDate = getNow();
    let report: FloodReportRecord | null = null;
    let claimed = false;

    if (dryRun) {
      const lookup = await deps.repo.getReportForDryRun(reportId);
      if (lookup.status === "not_found") {
        return { report_id: reportId, outcome: "not_found", decided_by: null, confidence_score: null, dry_run: true };
      }
      if (lookup.status === "dismissed") {
        return {
          report_id: reportId,
          outcome: "dismissed",
          decided_by: null,
          confidence_score: null,
          current_status: lookup.currentStatus,
          dry_run: true,
        };
      }
      report = lookup.report;
    } else {
      const claimRes = await deps.repo.claim(reportId, runId, opts.source);
      if (claimRes.status === "not_found") {
        return { report_id: reportId, outcome: "not_found", decided_by: null, confidence_score: null, dry_run: false };
      }
      if (claimRes.status === "dismissed") {
        return {
          report_id: reportId,
          outcome: "dismissed",
          decided_by: null,
          confidence_score: null,
          current_status: claimRes.currentStatus,
          dry_run: false,
        };
      }
      if (claimRes.status === "busy" || claimRes.status === "skipped_max_attempts") {
        return { report_id: reportId, outcome: claimRes.status, decided_by: null, confidence_score: null, dry_run: false };
      }
      report = claimRes.report;
      claimed = true;
    }

    const workDir = path.join(os.tmpdir(), "flood-verificator", runId);
    const geminiCalls: GeminiUsageRecord[] = [];
    let liveness: LivenessAssessment | null = null;
    let signals: AggregatedSignals | null = null;
    let decidedBy: "rule" | "local_ensemble" | "gemini_tiebreaker" | null = null;
    let escalationReasons: string[] = [];

    try {
      const fastRuleDecision = checkPreMediaRules(report.location, Boolean(report.photo_storage_path), Boolean(report.video_storage_path));
      let decision: DecisionResult;
      let downloaded: DownloadedReportMedia = {};

      if (fastRuleDecision) {
        decision = fastRuleDecision;
      } else {
        downloaded = await deps.media.downloadReportMedia(report, workDir);
        liveness = await deps.media.assessLiveness({ videoPath: downloaded.videoPath, photoBuffer: downloaded.photo, reportCreatedAt: report.created_at?.toDate?.(), workDir });

        if (liveness.status === "fail") {
          decision = decide({ hazardType: report.hazard_type, location: report.location, hasPhoto: Boolean(downloaded.photo), hasVideo: Boolean(downloaded.videoPath), liveness, signals: null });
        } else {
          const hasVisualMedia = Boolean(downloaded.photo || liveness.frames.length > 0);
          if (!isFloodHazardType(report.hazard_type)) {
            decision = decide({ hazardType: report.hazard_type, location: report.location, hasPhoto: Boolean(downloaded.photo), hasVideo: Boolean(downloaded.videoPath), hasVisualMedia, liveness, signals: null });
          } else {
            const photoSignals = downloaded.photo ? await deps.ml.analyzeImageSignals(downloaded.photo) : null;
            const frameSignals: ImageSignals[] = [];
            for (const frame of liveness.frames) frameSignals.push(await deps.ml.analyzeImageSignals(frame));
            signals = aggregateSignals(photoSignals, frameSignals);
            decision = decide({ hazardType: report.hazard_type, location: report.location, hasPhoto: Boolean(downloaded.photo), hasVideo: Boolean(downloaded.videoPath), hasVisualMedia, liveness, signals });
          }
        }
      }

      escalationReasons = decision.escalation_reasons;
      let verified = false;
      let confidenceScore = decision.confidence_score;
      let overview = "";
      let detectedHazards: HazardTag[] = [];
      let rejectionReason: string | null = decision.rejection_reason;
      let modelVersion = "rule-engine-v1";
      let nonFatalError: string | null = null;

      if (decision.action === "escalate") {
        const tieRes = await deps.llm.tieBreak({
          images: selectTieBreakerImages(downloaded.photo, liveness?.frames ?? []),
          report: { id: report.id, hazard_type: report.hazard_type, severity: report.severity, description: report.description, location_name: report.location?.location_name, questionnaire: report.questionnaire },
          livenessSummary: { status: liveness?.status ?? "unavailable", soft_flags: liveness?.soft_flags ?? [], motion_mean: liveness?.motion_mean ?? null, min_photo_frame_hamming: liveness?.min_photo_frame_hamming ?? null },
          localSignalsSummary: signals ? { clsFlood: signals.combined.clsFlood, clsVeto: signals.combined.clsVeto, segScore: signals.combined.segScore, localScore: signals.combined.localScore, agree: signals.agree, clsVerdict: signals.combined.clsVerdict, segVerdict: signals.combined.segVerdict } : null,
        });
        geminiCalls.push(tieRes.usage);
        verified = tieRes.is_genuine_flood;
        confidenceScore = Number((verified ? tieRes.confidence : 1 - tieRes.confidence).toFixed(2));
        overview = tieRes.overview;
        detectedHazards = verified ? tieRes.detected_hazards : [];
        rejectionReason = verified ? null : tieRes.rejection_reason;
        decidedBy = "gemini_tiebreaker";
        modelVersion = VERIFICATION_CONFIG.tieBreakerModel;
      } else if (decision.decided_by === "rule") {
        decidedBy = "rule";
        const tpl = buildTemplateNarrative({ verified: false, confidenceScore, rejectionReason: decision.rejection_reason, locationName: report.location?.location_name });
        overview = tpl.overview;
        rejectionReason = tpl.rejectionReason;
      } else {
        verified = decision.action === "verified";
        decidedBy = "local_ensemble";
        try {
          const sumRes = await deps.llm.summarize({
            image: downloaded.photo ?? liveness?.frames[0],
            verified,
            confidence_score: confidenceScore,
            default_rejection_reason: decision.rejection_reason,
            report: { id: report.id, hazard_type: report.hazard_type, severity: report.severity, description: report.description, location_name: report.location?.location_name, questionnaire: report.questionnaire },
            signalsSummary: { prediction: verified ? "flood_outdoor" : "no_flood", clsFlood: signals?.combined.clsFlood ?? 0, clsVeto: signals?.combined.clsVeto ?? 0, segScore: signals?.combined.segScore ?? 0, waterCoverageMax: signals?.combined.waterCoverageMax ?? 0 },
          });
          geminiCalls.push(sumRes.usage);
          overview = sumRes.overview;
          detectedHazards = verified ? sumRes.detected_hazards : [];
          rejectionReason = verified ? null : sumRes.rejection_reason;
          modelVersion = `onnx-ensemble-v1+${VERIFICATION_CONFIG.summaryModel}`;
        } catch (sumErr: unknown) {
          nonFatalError = `summary_fallback: ${sumErr instanceof Error ? sumErr.message : String(sumErr)}`;
          const tpl = buildTemplateNarrative({ verified, confidenceScore, rejectionReason: decision.rejection_reason, locationName: report.location?.location_name });
          overview = tpl.overview;
          detectedHazards = tpl.detectedHazards;
          rejectionReason = tpl.rejectionReason;
          modelVersion = "onnx-ensemble-v1";
        }
      }

      const nearestSafeSpot = verified ? await deps.safeSpots.findNearestSafeSpot(report.location!.latitude!, report.location!.longitude!) : null;
      const finishedDate = getNow();

      if (dryRun) {
        const nowTs = Timestamp.fromDate(finishedDate);
        const previewReportNumber = verified ? formatReportNumber(formatMalaysiaYear(finishedDate), 0) : null;
        const previewUpdate = verified
          ? buildVerifiedUpdate({ report, reportNumber: previewReportNumber!, confidenceScore, overview, detectedHazards, modelVersion, nearestSafeSpot: nearestSafeSpot!, now: nowTs })
          : buildRejectedUpdate({ report, confidenceScore, overview, modelVersion, rejectionReason: rejectionReason ?? "No hazard detected in submitted media.", now: nowTs });
        return {
          report_id: reportId,
          outcome: verified ? "verified" : "rejected",
          decided_by: decidedBy,
          confidence_score: confidenceScore,
          report_number: previewReportNumber,
          rejection_reason: rejectionReason,
          dry_run: true,
          preview_update: previewUpdate,
        };
      }

      const audit: VerificationRunAudit = {
        run_id: runId,
        report_id: reportId,
        source: opts.source,
        dry_run: false,
        started_at: Timestamp.fromDate(startedDate),
        finished_at: Timestamp.fromDate(finishedDate),
        outcome: verified ? "verified" : "rejected",
        decided_by: decidedBy,
        confidence_score: confidenceScore,
        escalation_reasons: escalationReasons,
        signals,
        liveness: stripFrames(liveness),
        gemini_calls: geminiCalls,
        error_message: nonFatalError,
        thresholds: thresholdSnapshot(),
      };

      const committed = await deps.repo.commit({ reportId, runId, verified, confidenceScore, overview, detectedHazards, modelVersion, rejectionReason, nearestSafeSpot, nowDate: finishedDate, audit });
      return {
        report_id: reportId,
        outcome: verified ? "verified" : "rejected",
        decided_by: decidedBy,
        confidence_score: confidenceScore,
        report_number: committed.reportNumber,
        rejection_reason: rejectionReason,
        dry_run: false,
      };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (claimed && !dryRun) {
        await deps.repo.releaseWithError(reportId, runId, errorMessage).catch(() => {});
        await deps.repo.writeRun({
          run_id: runId,
          report_id: reportId,
          source: opts.source,
          dry_run: false,
          started_at: Timestamp.fromDate(startedDate),
          finished_at: Timestamp.fromDate(getNow()),
          outcome: "error",
          decided_by: decidedBy,
          confidence_score: null,
          escalation_reasons: escalationReasons,
          signals,
          liveness: stripFrames(liveness),
          gemini_calls: geminiCalls,
          error_message: errorMessage,
          thresholds: thresholdSnapshot(),
        }).catch(() => {});
      }
      return {
        report_id: reportId,
        outcome: "error",
        decided_by: decidedBy,
        confidence_score: null,
        error: errorMessage,
        dry_run: dryRun,
      };
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  return {
    verifyReport: (reportId, opts) => withLock(() => verifyReportUnlocked(reportId, opts)),
    async runPendingBatch(opts) {
      const pending = await deps.repo.fetchPendingReports(VERIFICATION_CONFIG.batchLimit);
      const results: VerifyReportResult[] = [];
      const counts: Record<string, number> = { verified: 0, rejected: 0, dismissed: 0, busy: 0, not_found: 0, skipped_max_attempts: 0, error: 0 };
      for (const rep of pending) {
        const res = await withLock(() => verifyReportUnlocked(rep.id, { source: opts.source, dryRun: opts.dryRun }));
        results.push(res);
        counts[res.outcome] = (counts[res.outcome] ?? 0) + 1;
      }
      return { total_found: pending.length, processed: results.length, counts, results };
    },
  };
}
