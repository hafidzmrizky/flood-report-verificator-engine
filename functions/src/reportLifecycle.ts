import {
  Timestamp,
  type DocumentData,
  type Firestore,
  type UpdateData,
} from "firebase-admin/firestore";

export interface LifecycleLogger {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
}

export interface LifecycleConfig {
  subsidingVoteThreshold: number;
  resolveVoteThreshold: number;
  staleWithVoteSubsideHours: number;
  staleWithVoteResolveHours: number;
  subsidingToResolvedHours: number;
  autoSubsideHours: number;
  autoResolveHours: number;
}

export type ActiveReportStatus = "verified" | "subsiding";
export type LifecycleTargetStatus = "subsiding" | "resolved";

export type LifecycleTriggerReason =
  | "community_subsided_votes"
  | "stale_with_subsided_vote"
  | "subsiding_timeout"
  | "stale_auto_subside"
  | "stale_auto_resolve"
  | null;

export interface LifecycleInput {
  currentStatus: string;
  subsidedVotes: number;
  confirmVotes: number;
  lastActivityMs: number;
  nowMs: number;
}

export interface LifecycleDecision {
  nextStatus: LifecycleTargetStatus | null;
  triggerReason: LifecycleTriggerReason;
  staleHours: number;
  title: string | null;
  message: string | null;
  actorName: string | null;
  actorRole: "community" | "system" | null;
}

export interface ProcessReportResult {
  reportId: string;
  previousStatus: string | null;
  nextStatus: LifecycleTargetStatus | null;
  triggerReason: LifecycleTriggerReason;
  subsidedVotes: number;
  confirmVotes: number;
  staleHours: number;
  updated: boolean;
}

export interface SweepSummary {
  scanned: number;
  transitioned_to_subsiding: number;
  transitioned_to_resolved: number;
  unchanged: number;
  errors: number;
  results: ProcessReportResult[];
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number
): number {
  if (!raw || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getLifecycleConfig(
  env: Record<string, string | undefined> = process.env
): LifecycleConfig {
  return {
    subsidingVoteThreshold: Math.floor(
      parsePositiveNumber(env.LIFECYCLE_SUBSIDING_VOTES, 2)
    ),
    resolveVoteThreshold: Math.floor(
      parsePositiveNumber(env.LIFECYCLE_RESOLVE_VOTES, 3)
    ),
    staleWithVoteSubsideHours: parsePositiveNumber(
      env.LIFECYCLE_STALE_VOTE_SUBSIDE_HOURS,
      6
    ),
    staleWithVoteResolveHours: parsePositiveNumber(
      env.LIFECYCLE_STALE_VOTE_RESOLVE_HOURS,
      12
    ),
    subsidingToResolvedHours: parsePositiveNumber(
      env.LIFECYCLE_SUBSIDING_RESOLVE_HOURS,
      6
    ),
    autoSubsideHours: parsePositiveNumber(env.LIFECYCLE_AUTO_SUBSIDE_HOURS, 12),
    autoResolveHours: parsePositiveNumber(env.LIFECYCLE_AUTO_RESOLVE_HOURS, 24),
  };
}

export function toMillisSafe(value: unknown): number | null {
  if (!value) {
    return null;
  }
  if (value instanceof Timestamp) {
    return value.toMillis();
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "object") {
    const maybe = value as {
      toMillis?: () => number;
      _seconds?: number;
      seconds?: number;
    };
    if (typeof maybe.toMillis === "function") {
      return maybe.toMillis();
    }
    const secs =
      typeof maybe._seconds === "number" ?
        maybe._seconds :
        typeof maybe.seconds === "number" ?
          maybe.seconds :
          null;
    if (secs !== null) {
      return secs * 1000;
    }
  }
  return null;
}

export function getLastActivityMs(
  data: Record<string, unknown>,
  fallbackMs: number
): number {
  const latestUpdate = data.latest_update as
    | Record<string, unknown>
    | undefined;
  const verification = data.verification as
    | Record<string, unknown>
    | undefined;

  const candidates = [
    toMillisSafe(latestUpdate?.updated_at),
    toMillisSafe(data.updated_at),
    toMillisSafe(verification?.verified_at),
    toMillisSafe(data.created_at),
  ].filter((ms): ms is number => ms !== null && Number.isFinite(ms));

  if (candidates.length === 0) {
    return fallbackMs;
  }
  return Math.max(...candidates);
}

export function evaluateReportLifecycle(
  input: LifecycleInput,
  config: LifecycleConfig = getLifecycleConfig()
): LifecycleDecision {
  const staleHours = Math.max(0, (input.nowMs - input.lastActivityMs) / 3.6e6);
  const roundedHours = Number(staleHours.toFixed(2));
  const noChange: LifecycleDecision = {
    nextStatus: null,
    triggerReason: null,
    staleHours: roundedHours,
    title: null,
    message: null,
    actorName: null,
    actorRole: null,
  };

  if (
    input.currentStatus !== "verified" &&
    input.currentStatus !== "subsiding"
  ) {
    return noChange;
  }

  const votes = Math.max(0, input.subsidedVotes);
  const confirms = Math.max(0, input.confirmVotes);

  // resolve checks r priority over subsiding checks, so it does it first
  if (votes >= config.resolveVoteThreshold && votes >= confirms) {
    return {
      nextStatus: "resolved",
      triggerReason: "community_subsided_votes",
      staleHours: roundedHours,
      title: "Flood Resolved",
      message: `${votes} community vote(s) reported floodwater subsided.`,
      actorName: "Community Votes",
      actorRole: "community",
    };
  }

  if (votes >= 1 && staleHours >= config.staleWithVoteResolveHours) {
    return {
      nextStatus: "resolved",
      triggerReason: "stale_with_subsided_vote",
      staleHours: roundedHours,
      title: "Flood Resolved",
      message: `Marked resolved after ${Math.floor(staleHours)}h with ` +
        `${votes} subsided vote(s).`,
      actorName: "Community Votes",
      actorRole: "community",
    };
  }

  if (
    input.currentStatus === "subsiding" &&
    staleHours >= config.subsidingToResolvedHours
  ) {
    return {
      nextStatus: "resolved",
      triggerReason: "subsiding_timeout",
      staleHours: roundedHours,
      title: "Flood Resolved",
      message: `Automatically resolved after ${Math.floor(staleHours)}h ` +
        "in subsiding state with no new reports.",
      actorName: "Automated Expiry",
      actorRole: "system",
    };
  }

  if (staleHours >= config.autoResolveHours) {
    return {
      nextStatus: "resolved",
      triggerReason: "stale_auto_resolve",
      staleHours: roundedHours,
      title: "Flood Resolved",
      message: `Automatically resolved after ${Math.floor(staleHours)}h ` +
        "with no recent updates.",
      actorName: "Automated Expiry",
      actorRole: "system",
    };
  }

  // check for subsiding when current status is verified, and either enough votes or stale hours have passed
  if (input.currentStatus === "verified") {
    if (votes >= config.subsidingVoteThreshold) {
      return {
        nextStatus: "subsiding",
        triggerReason: "community_subsided_votes",
        staleHours: roundedHours,
        title: "Water Receding",
        message: `${votes} community vote(s) reported floodwater receding.`,
        actorName: "Community Votes",
        actorRole: "community",
      };
    }

    if (votes >= 1 && staleHours >= config.staleWithVoteSubsideHours) {
      return {
        nextStatus: "subsiding",
        triggerReason: "stale_with_subsided_vote",
        staleHours: roundedHours,
        title: "Water Receding",
        message: `Marked subsiding after ${Math.floor(staleHours)}h with ` +
          `${votes} subsided vote(s).`,
        actorName: "Community Votes",
        actorRole: "community",
      };
    }

    if (staleHours >= config.autoSubsideHours) {
      return {
        nextStatus: "subsiding",
        triggerReason: "stale_auto_subside",
        staleHours: roundedHours,
        title: "Water Receding",
        message: `Marked subsiding after ${Math.floor(staleHours)}h ` +
          "with no recent updates.",
        actorName: "Automated Expiry",
        actorRole: "system",
      };
    }
  }

  return noChange;
}

export function buildLifecycleReportUpdate(params: {
  reportId: string;
  reportData: Record<string, unknown>;
  decision: LifecycleDecision;
  now: Timestamp;
}): Record<string, unknown> {
  const { reportId, reportData, decision, now } = params;
  if (!decision.nextStatus || !decision.title || !decision.message) {
    throw new Error("Cannot build update for a no-op lifecycle decision.");
  }

  const prevLatest = reportData.latest_update as
    | Record<string, unknown>
    | undefined;
  const prevUpdateNum =
    typeof prevLatest?.update_number === "number" ?
      prevLatest.update_number :
      1;
  const nextUpdateNum = prevUpdateNum + 1;

  const existingTimeline = Array.isArray(reportData.timeline) ?
    [...(reportData.timeline as Array<Record<string, unknown>>)] :
    [];
  const nextStep = existingTimeline.length + 1;
  const actorName = decision.actorName ?? "Automated Expiry";
  const actorRole = decision.actorRole ?? "system";

  const latestUpdate = {
    report_id: reportId,
    update_number: nextUpdateNum,
    updated_by_name: actorName,
    updated_by_role: actorRole,
    status: decision.nextStatus,
    message: decision.message,
    photo_url:
      typeof reportData.photo_url === "string" ? reportData.photo_url : null,
    updated_at: now,
  };

  const timelineEntry = {
    step: nextStep,
    status: decision.nextStatus,
    title: decision.title,
    note: decision.message,
    actor_name: actorName,
    actor_role: actorRole,
    timestamp: now,
  };

  return {
    status: decision.nextStatus,
    latest_update: latestUpdate,
    timeline: [...existingTimeline, timelineEntry],
    updated_at: now,
    resolved_at: decision.nextStatus === "resolved" ? now : null,
  };
}

export async function processReportLifecycle(params: {
  db: Firestore;
  reportId: string;
  now?: Date;
  config?: LifecycleConfig;
  logger?: LifecycleLogger;
}): Promise<ProcessReportResult> {
  const { db, reportId } = params;
  const log = params.logger ?? console;
  const nowDate = params.now ?? new Date();
  const config = params.config ?? getLifecycleConfig();

  const reportRef = db.collection("flood_reports").doc(reportId);
  const disputesSnap = await reportRef.collection("disputes").get();
  let subsidedVotes = 0;
  for (const doc of disputesSnap.docs) {
    if (doc.data().reason === "flood_subsided") {
      subsidedVotes += 1;
    }
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(reportRef);
    if (!snap.exists) {
      return {
        reportId,
        previousStatus: null,
        nextStatus: null,
        triggerReason: null,
        subsidedVotes,
        confirmVotes: 0,
        staleHours: 0,
        updated: false,
      };
    }

    const data = snap.data() as Record<string, unknown>;
    const currentStatus =
      typeof data.status === "string" ? data.status : "";
    const confirmVotes = Math.max(0, Number(data.verification_count ?? 0));
    const lastActivityMs = getLastActivityMs(data, nowDate.getTime());

    const decision = evaluateReportLifecycle(
      {
        currentStatus,
        subsidedVotes,
        confirmVotes,
        lastActivityMs,
        nowMs: nowDate.getTime(),
      },
      config
    );

    if (!decision.nextStatus) {
      return {
        reportId,
        previousStatus: currentStatus,
        nextStatus: null,
        triggerReason: null,
        subsidedVotes,
        confirmVotes,
        staleHours: decision.staleHours,
        updated: false,
      };
    }

    const nowTs = Timestamp.fromDate(nowDate);
    const updatePayload = buildLifecycleReportUpdate({
      reportId,
      reportData: data,
      decision,
      now: nowTs,
    });

    tx.update(reportRef, updatePayload as UpdateData<DocumentData>);
    log.info("Updated flood report lifecycle status", {
      reportId,
      previousStatus: currentStatus,
      nextStatus: decision.nextStatus,
      triggerReason: decision.triggerReason,
      subsidedVotes,
      confirmVotes,
      staleHours: decision.staleHours,
    });

    return {
      reportId,
      previousStatus: currentStatus,
      nextStatus: decision.nextStatus,
      triggerReason: decision.triggerReason,
      subsidedVotes,
      confirmVotes,
      staleHours: decision.staleHours,
      updated: true,
    };
  });
}

export async function sweepStaleAndSubsidedReports(params: {
  db: Firestore;
  now?: Date;
  limit?: number;
  config?: LifecycleConfig;
  logger?: LifecycleLogger;
}): Promise<SweepSummary> {
  const { db } = params;
  const log = params.logger ?? console;
  const limit = params.limit ?? 100;
  const nowDate = params.now ?? new Date();
  const config = params.config ?? getLifecycleConfig();

  const snap = await db
    .collection("flood_reports")
    .where("status", "in", ["verified", "subsiding"])
    .limit(limit)
    .get();

  const summary: SweepSummary = {
    scanned: snap.docs.length,
    transitioned_to_subsiding: 0,
    transitioned_to_resolved: 0,
    unchanged: 0,
    errors: 0,
    results: [],
  };

  for (const doc of snap.docs) {
    try {
      const res = await processReportLifecycle({
        db,
        reportId: doc.id,
        now: nowDate,
        config,
        logger: log,
      });
      summary.results.push(res);
      if (res.nextStatus === "subsiding") {
        summary.transitioned_to_subsiding += 1;
      } else if (res.nextStatus === "resolved") {
        summary.transitioned_to_resolved += 1;
      } else {
        summary.unchanged += 1;
      }
    } catch (err) {
      summary.errors += 1;
      log.error("Failed lifecycle check for report", {
        reportId: doc.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return summary;
}
