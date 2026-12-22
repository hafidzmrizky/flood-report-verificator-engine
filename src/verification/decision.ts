import { isInsideUniversitiMalaya } from "../services/geofence";
import type { ImageSignals } from "../services/ml";
import type { LivenessAssessment } from "../services/video";
import { VERIFICATION_CONFIG } from "./config";

export type ClsVerdict = "flood" | "normal_water" | "no_flood";
export type SegVerdict = "water" | "no_water";
export type GroupVerdict = "flood" | "no_flood";

export interface GroupSignalSummary {
  count: number;
  clsFlood: number;
  clsVeto: number;
  segScore: number;
  waterCoverageMax: number;
  localScore: number;
  clsVerdict: ClsVerdict;
  clsConf: number;
  segVerdict: SegVerdict;
  segConf: number;
  agree: boolean;
  verdict: GroupVerdict | null;
}

export interface AggregatedSignals {
  combined: GroupSignalSummary;
  photo: GroupSignalSummary | null;
  frames: GroupSignalSummary | null;
  crossGroupDisagree: boolean;
  agree: boolean;
  verdict: GroupVerdict | null;
}

export interface DecisionInput {
  hazardType?: string | null;
  location?: { latitude?: unknown; longitude?: unknown } | null;
  hasPhoto: boolean;
  hasVideo: boolean;
  hasVisualMedia?: boolean;
  liveness: Pick<LivenessAssessment, "status" | "hard_fail_code">;
  signals: AggregatedSignals | null;
}

export interface DecisionResult {
  action: "verified" | "rejected" | "escalate";
  decided_by: "rule" | "local_ensemble" | null;
  confidence_score: number;
  rejection_reason: string | null;
  escalation_reasons: string[];
}

const FLOOD_HAZARD_TYPES = new Set([
  "flood",
  "flash_flood",
  "floodwater",
  "rising_water",
  "submerged_road",
  "standing_water",
  "waterlogging",
  "drain_overflow",
  "river_overflow",
]);

export function normalizeHazardType(hazardType?: string | null): string {
  if (typeof hazardType !== "string") return "";
  return hazardType
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function isFloodHazardType(hazardType?: string | null): boolean {
  const normalized = normalizeHazardType(hazardType);
  if (!normalized) return true;
  return FLOOD_HAZARD_TYPES.has(normalized) || normalized.includes("flood") || normalized.includes("water");
}

const clamp01 = (val: number) => Math.max(0, Math.min(1, val));

function summarizeGroup(items: ImageSignals[]): GroupSignalSummary {
  if (items.length === 0) throw new Error("Cannot summarize an empty image signal group.");

  let sumFlood = 0;
  let sumVeto = 0;
  let sumSeg = 0;
  let maxCoverage = 0;

  for (const item of items) {
    sumFlood += item.classProbabilities.flood_outdoor ?? 0;
    sumVeto += item.classProbabilities.normal_water ?? 0;
    sumSeg += item.waterCoverageRatio >= VERIFICATION_CONFIG.segCoverageMin ? item.waterConfidence : 0;
    if (item.waterCoverageRatio > maxCoverage) maxCoverage = item.waterCoverageRatio;
  }

  const n = items.length;
  const clsFlood = sumFlood / n;
  const clsVeto = sumVeto / n;
  const segScore = sumSeg / n;
  const localScore = clamp01(VERIFICATION_CONFIG.clsFloodWeight * clsFlood + VERIFICATION_CONFIG.segScoreWeight * segScore);

  const clsVerdict: ClsVerdict = clsFlood >= VERIFICATION_CONFIG.clsVerdictThreshold ? "flood" : clsVeto >= VERIFICATION_CONFIG.clsVerdictThreshold ? "normal_water" : "no_flood";
  const clsConf = clsVerdict === "normal_water" ? clsVeto : Math.max(clsFlood, 1 - clsFlood);
  const segVerdict: SegVerdict = segScore >= VERIFICATION_CONFIG.segVerdictThreshold ? "water" : "no_water";
  const segConf = Math.max(segScore, 1 - segScore);

  let agree = false;
  let verdict: GroupVerdict | null = null;
  if (clsVerdict === "flood" && segVerdict === "water") {
    agree = true;
    verdict = "flood";
  } else if (clsVerdict === "no_flood" && segVerdict === "no_water") {
    agree = true;
    verdict = "no_flood";
  } else if (clsVerdict === "normal_water") {
    agree = true;
    verdict = "no_flood";
  }

  return {
    count: n,
    clsFlood,
    clsVeto,
    segScore,
    waterCoverageMax: maxCoverage,
    localScore,
    clsVerdict,
    clsConf,
    segVerdict,
    segConf,
    agree,
    verdict,
  };
}

export function aggregateSignals(photoSignals: ImageSignals | null, frameSignals: ImageSignals[]): AggregatedSignals | null {
  const all = [...(photoSignals ? [photoSignals] : []), ...frameSignals];
  if (all.length === 0) return null;

  const photo = photoSignals ? summarizeGroup([photoSignals]) : null;
  const frames = frameSignals.length > 0 ? summarizeGroup(frameSignals) : null;
  const combined = summarizeGroup(all);
  const crossGroupDisagree = Boolean(photo && frames && (!photo.agree || !frames.agree || photo.verdict !== frames.verdict));
  const agree = combined.agree && !crossGroupDisagree;

  return { combined, photo, frames, crossGroupDisagree, agree, verdict: agree ? combined.verdict : null };
}

function isWithinUmBoundsSafe(location: DecisionInput["location"]): boolean {
  if (!location || typeof location.latitude !== "number" || typeof location.longitude !== "number") return false;
  try {
    return isInsideUniversitiMalaya(location.latitude, location.longitude);
  } catch {
    return false;
  }
}

export function checkPreMediaRules(location: DecisionInput["location"], hasPhoto: boolean, hasVideo: boolean): DecisionResult | null {
  if (!isWithinUmBoundsSafe(location)) {
    return {
      action: "rejected",
      decided_by: "rule",
      confidence_score: 0.0,
      rejection_reason: "Reported location is outside the Universiti Malaya campus zone.",
      escalation_reasons: [],
    };
  }
  if (!hasPhoto && !hasVideo) {
    return {
      action: "rejected",
      decided_by: "rule",
      confidence_score: 0.0,
      rejection_reason: "No photo or video evidence was attached.",
      escalation_reasons: [],
    };
  }
  return null;
}

export function decide(input: DecisionInput): DecisionResult {
  const preMediaReject = checkPreMediaRules(input.location, input.hasPhoto, input.hasVideo);
  if (preMediaReject) return preMediaReject;

  if (input.liveness.status === "fail") {
    return {
      action: "rejected",
      decided_by: "rule",
      confidence_score: VERIFICATION_CONFIG.ruleRejectLivenessConfidence,
      rejection_reason: `Video liveness check failed (${input.liveness.hard_fail_code ?? "unknown"}).`,
      escalation_reasons: [],
    };
  }
  if (!isFloodHazardType(input.hazardType)) {
    if (input.hasVisualMedia === false) {
      return {
        action: "rejected",
        decided_by: "rule",
        confidence_score: 0.0,
        rejection_reason: "No analyzable visual media frames were available.",
        escalation_reasons: [],
      };
    }
    return {
      action: "escalate",
      decided_by: null,
      confidence_score: 0,
      rejection_reason: null,
      escalation_reasons: [`non_flood_hazard_type:${normalizeHazardType(input.hazardType)}`],
    };
  }
  if (!input.signals) {
    return {
      action: "rejected",
      decided_by: "rule",
      confidence_score: 0.0,
      rejection_reason: "No analyzable visual media frames were available.",
      escalation_reasons: [],
    };
  }

  const escalationReasons: string[] = [];
  if (!input.signals.agree) escalationReasons.push(input.signals.crossGroupDisagree ? "photo_video_verdict_disagreement" : "classifier_segmentation_disagreement");
  if (input.signals.combined.clsConf < VERIFICATION_CONFIG.clsHighConfidence && input.signals.combined.segConf < VERIFICATION_CONFIG.segHighConfidence) escalationReasons.push("low_confidence_both_models");
  if (input.signals.verdict === "flood" && (input.liveness.status === "unavailable" || input.liveness.status === "suspicious")) escalationReasons.push(`liveness_${input.liveness.status}_on_flood_claim`);

  const roundedConfidence = Number(input.signals.combined.localScore.toFixed(2));
  if (escalationReasons.length > 0) {
    return {
      action: "escalate",
      decided_by: null,
      confidence_score: roundedConfidence,
      rejection_reason: null,
      escalation_reasons: escalationReasons,
    };
  }
  if (input.signals.verdict === "flood") {
    return {
      action: "verified",
      decided_by: "local_ensemble",
      confidence_score: roundedConfidence,
      rejection_reason: null,
      escalation_reasons: [],
    };
  }

  const rejectionReason = input.signals.combined.clsVerdict === "normal_water"
    ? "Visual evidence shows a normal water body rather than an active flood hazard."
    : "No hazard detected in submitted visual evidence.";
  return {
    action: "rejected",
    decided_by: "local_ensemble",
    confidence_score: roundedConfidence,
    rejection_reason: rejectionReason,
    escalation_reasons: [],
  };
}
