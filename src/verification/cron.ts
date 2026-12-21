import { cron } from "@elysiajs/cron";
import { Cron } from "croner";
import { VERIFICATION_CONFIG } from "./config";
import type { VerificationEngine } from "./engine";

export interface CronScheduleInfo {
  name: string;
  pattern: string;
  timezone: string;
  enabled: boolean;
  next_runs: string[];
}

export function getCronScheduleInfo(): CronScheduleInfo {
  const schedulePreview = new Cron(VERIFICATION_CONFIG.cronPattern, {
    timezone: VERIFICATION_CONFIG.cronTimezone,
  });

  return {
    name: "verify-pending-reports",
    pattern: VERIFICATION_CONFIG.cronPattern,
    timezone: VERIFICATION_CONFIG.cronTimezone,
    enabled: VERIFICATION_CONFIG.cronEnabled,
    next_runs: schedulePreview.nextRuns(3).map((d) => d.toISOString()),
  };
}

export function createVerificationCronPlugin(getEngine: () => VerificationEngine) {
  return cron({
    name: "verify-pending-reports",
    pattern: VERIFICATION_CONFIG.cronPattern,
    timezone: VERIFICATION_CONFIG.cronTimezone,
    protect: true,
    async run() {
      const started = Date.now();
      console.log(
        `Cron [verify-pending-reports] starting batch (pattern="${VERIFICATION_CONFIG.cronPattern}", tz="${VERIFICATION_CONFIG.cronTimezone}")`
      );
      try {
        const summary = await getEngine().runPendingBatch({ source: "cron" });
        const elapsedMs = Date.now() - started;
        console.log(
          `Cron [verify-pending-reports] finished in ${elapsedMs}ms: found=${summary.total_found}, counts=${JSON.stringify(summary.counts)}`
        );
      } catch (err: unknown) {
        console.error(
          `Cron [verify-pending-reports] failed:`,
          err instanceof Error ? err.stack ?? err.message : String(err)
        );
      }
    },
  });
}
