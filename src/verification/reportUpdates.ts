import { Timestamp } from "firebase-admin/firestore";
import type { NearestSafeSpot } from "../services/safeSpots";
import type { HazardTag } from "./config";
import { isFloodHazardType, normalizeHazardType } from "./decision";

export interface TimelineStep {
  step: number;
  status: string;
  title: string;
  note: string;
  actor_name: string;
  actor_role: "reporter" | "ai" | "community" | "admin";
  photo_url?: string | null;
  timestamp: Timestamp;
}

export interface FloodReportRecord {
  id: string;
  report_number?: string;
  reporter_uid?: string;
  reporter_name?: string;
  hazard_type?: string;
  severity?: string;
  status?: string;
  public_visible?: boolean;
  confidence_score?: number;
  description?: string;
  photo_url?: string | null;
  photo_storage_path?: string | null;
  video_url?: string | null;
  video_storage_path?: string | null;
  location?: { latitude?: number; longitude?: number; location_name?: string; campus_zone?: string; within_um_bounds?: boolean };
  questionnaire?: Record<string, unknown>;
  local_precheck?: Record<string, unknown>;
  verification?: Record<string, unknown>;
  verification_count?: number;
  timeline?: unknown;
  created_at?: Timestamp;
  updated_at?: Timestamp;
}

export const formatMalaysiaYear = (date: Date): number => Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kuala_Lumpur", year: "numeric" }).format(date));

export const formatReportNumber = (year: number, seq: number): string => `UM-${year}-${String(seq).padStart(4, "0")}`;

function buildSubmittedStep(report: FloodReportRecord, fallbackTimestamp: Timestamp): TimelineStep {
  const reporterName = report.reporter_name || "Reporter";
  const hasPhoto = Boolean(report.photo_storage_path || report.photo_url);
  const hasVideo = Boolean(report.video_storage_path || report.video_url);
  const note = hasPhoto && hasVideo ? `Video & snapshot uploaded by ${reporterName}` : hasPhoto ? `Snapshot uploaded by ${reporterName}` : hasVideo ? `Video uploaded by ${reporterName}` : `Report uploaded by ${reporterName}`;
  return {
    step: 1,
    status: "pending_verification",
    title: "Report Submitted",
    note,
    actor_name: reporterName,
    actor_role: "reporter",
    timestamp: report.created_at ?? fallbackTimestamp,
  };
}

export const buildBaseTimeline = (report: FloodReportRecord, fallbackTimestamp: Timestamp): TimelineStep[] =>
  Array.isArray(report.timeline) && report.timeline.length > 0 ? [...(report.timeline as TimelineStep[])] : [buildSubmittedStep(report, fallbackTimestamp)];

export interface VerifiedUpdateInput {
  report: FloodReportRecord;
  reportNumber: string;
  confidenceScore: number;
  overview: string;
  detectedHazards: HazardTag[];
  modelVersion: string;
  nearestSafeSpot: NearestSafeSpot;
  now: Timestamp;
}

export function buildVerifiedUpdate(input: VerifiedUpdateInput) {
  const { report, now } = input;
  const baseTimeline = buildBaseTimeline(report, now);
  const confirmedLabel = isFloodHazardType(report.hazard_type)
    ? "floodwater"
    : normalizeHazardType(report.hazard_type).replace(/_/g, " ");
  const aiStep: TimelineStep = {
    step: baseTimeline.length + 1,
    status: "verified",
    title: "Verified by AI",
    note: `${Math.round(input.confidenceScore * 100)}% confidence — ${confirmedLabel} confirmed`,
    actor_name: "AI Verification",
    actor_role: "ai",
    timestamp: now,
  };

  return {
    report_number: input.reportNumber,
    status: "verified",
    public_visible: true,
    confidence_score: input.confidenceScore,
    verification: { verified: true, overview: input.overview, confidence_score: input.confidenceScore, detected_hazards: input.detectedHazards, verified_at: now, model_version: input.modelVersion, rejection_reason: null },
    nearest_safe_spot: {
      spot_id: input.nearestSafeSpot.spot_id,
      name: input.nearestSafeSpot.name,
      latitude: input.nearestSafeSpot.latitude,
      longitude: input.nearestSafeSpot.longitude,
      distance_meters: input.nearestSafeSpot.distance_meters,
      walking_minutes: input.nearestSafeSpot.walking_minutes,
      directions_note: input.nearestSafeSpot.directions_note,
    },
    latest_update: { report_id: report.id, update_number: 1, updated_by_name: report.reporter_name || "Reporter", updated_by_role: "reporter", status: "verified", message: "Initial report verified by AI.", photo_url: report.photo_url ?? null, updated_at: now },
    timeline: [...baseTimeline, aiStep],
    updated_at: now,
  };
}

export interface RejectedUpdateInput {
  report: FloodReportRecord;
  confidenceScore: number;
  overview: string;
  modelVersion: string;
  rejectionReason: string;
  now: Timestamp;
}

export function buildRejectedUpdate(input: RejectedUpdateInput) {
  const { report, now } = input;
  const baseTimeline = buildBaseTimeline(report, now);
  const aiStep: TimelineStep = { step: baseTimeline.length + 1, status: "rejected", title: "Rejected by AI", note: input.rejectionReason, actor_name: "AI Verification", actor_role: "ai", timestamp: now };

  return {
    status: "rejected",
    public_visible: false,
    confidence_score: input.confidenceScore,
    verification: {
      verified: false,
      overview: input.overview,
      confidence_score: input.confidenceScore,
      detected_hazards: [] as HazardTag[],
      verified_at: now,
      model_version: input.modelVersion,
      rejection_reason: input.rejectionReason,
    },
    timeline: [...baseTimeline, aiStep],
    updated_at: now,
  };
}
