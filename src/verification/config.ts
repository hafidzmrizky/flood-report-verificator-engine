function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  return raw.trim().toLowerCase() !== "false" && raw.trim() !== "0";
}

export const VERIFICATION_CONFIG = {
  cronPattern: process.env.VERIFICATION_CRON_PATTERN || "0 8,12,16 * * *",
  cronTimezone: process.env.VERIFICATION_CRON_TIMEZONE || "Asia/Kuala_Lumpur",
  cronEnabled: envBoolean("VERIFICATION_CRON_ENABLED", true),
  batchLimit: Math.floor(envNumber("VERIFICATION_BATCH_LIMIT", 50)),
  jobLockTtlMs: Math.floor(
    envNumber("VERIFICATION_LOCK_TTL_MS", 10 * 60 * 1000),
  ),
  maxAutoAttempts: Math.floor(envNumber("VERIFICATION_MAX_AUTO_ATTEMPTS", 5)),
  storageBucket:
    process.env.FIREBASE_STORAGE_BUCKET ||
    "climatechangeapp-eb997.firebasestorage.app",
  maxPhotoBytes: Math.floor(
    envNumber("VERIFICATION_MAX_PHOTO_BYTES", 15 * 1024 * 1024),
  ),
  maxVideoBytes: Math.floor(
    envNumber("VERIFICATION_MAX_VIDEO_BYTES", 150 * 1024 * 1024),
  ),
  mlLongEdgePx: Math.floor(envNumber("VERIFICATION_ML_LONG_EDGE_PX", 640)),
  geminiLongEdgePx: Math.floor(
    envNumber("VERIFICATION_GEMINI_LONG_EDGE_PX", 512),
  ),
  geminiJpegQuality: Math.floor(
    envNumber("VERIFICATION_GEMINI_JPEG_QUALITY", 70),
  ),
  ffmpegTimeoutMs: Math.floor(
    envNumber("VERIFICATION_FFMPEG_TIMEOUT_MS", 60_000),
  ),
  frameCount: Math.floor(envNumber("VERIFICATION_FRAME_COUNT", 6)),
  minVideoDurationSec: envNumber("VERIFICATION_MIN_VIDEO_DURATION_S", 1.0),
  maxVideoDurationSec: envNumber("VERIFICATION_MAX_VIDEO_DURATION_S", 180),
  minVideoDimensionPx: Math.floor(
    envNumber("VERIFICATION_MIN_VIDEO_DIM_PX", 240),
  ),
  staticMotionThreshold: envNumber("VERIFICATION_STATIC_MOTION_THRESHOLD", 1.5),
  abruptMotionThreshold: envNumber("VERIFICATION_ABRUPT_MOTION_THRESHOLD", 60),
  maxPhotoFrameHamming: Math.floor(
    envNumber("VERIFICATION_MAX_PHOTO_FRAME_HAMMING", 22),
  ),
  staleBeforeReportHours: envNumber("VERIFICATION_STALE_BEFORE_HOURS", 48),
  staleAfterReportHours: envNumber("VERIFICATION_STALE_AFTER_HOURS", 1),
  segCoverageMin: envNumber("VERIFICATION_SEG_COVERAGE_MIN", 0.02),
  clsFloodWeight: envNumber("VERIFICATION_CLS_FLOOD_WEIGHT", 0.6),
  segScoreWeight: envNumber("VERIFICATION_SEG_SCORE_WEIGHT", 0.4),
  clsVerdictThreshold: envNumber("VERIFICATION_CLS_VERDICT_THRESHOLD", 0.5),
  segVerdictThreshold: envNumber("VERIFICATION_SEG_VERDICT_THRESHOLD", 0.5),
  clsHighConfidence: envNumber("VERIFICATION_CLS_HIGH", 0.75),
  segHighConfidence: envNumber("VERIFICATION_SEG_HIGH", 0.65),
  ruleRejectLivenessConfidence: envNumber(
    "VERIFICATION_RULE_LIVENESS_CONF",
    0.05,
  ),
  tieBreakerModel: process.env.GOOGLE_AI_MODEL || "gemini-4-hydrogen",
  summaryModel: process.env.GOOGLE_AI_SUMMARY_MODEL || "gemini-3.5-flash-lite",
} as const;

export const HAZARD_ENUM = [
  "floodwater",
  "submerged_road",
  "rising_water",
  "flash_flood",
  "stranded_vehicle",
  "stranded_people",
  "blocked_drain",
  "blocked_route",
  "debris",
  "fallen_tree",
  "landslide_risk",
] as const;

export type HazardTag = (typeof HAZARD_ENUM)[number];
