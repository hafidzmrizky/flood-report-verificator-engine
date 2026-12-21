import { Elysia, t } from "elysia";
import { getCronScheduleInfo } from "../verification/cron";
import type { VerificationEngine } from "../verification/engine";

export const createVerifyRoutes = (getEngine: () => VerificationEngine) =>
  new Elysia()
    .get("/verify/cron", () => getCronScheduleInfo())
    .post(
      "/verify/run-pending",
      async ({ query }) => {
        const dryRun = query.dry_run === "true";
        const summary = await getEngine().runPendingBatch({ source: "api", dryRun });
        return { ok: true, dry_run: dryRun, ...summary };
      },
      { query: t.Object({ dry_run: t.Optional(t.String()) }) }
    )
    .post(
      "/verify/:reportId",
      async ({ params, query, set }) => {
        const result = await getEngine().verifyReport(params.reportId, { source: "api", dryRun: query.dry_run === "true" });

        if (result.outcome === "not_found") {
          set.status = 404;
          return { ok: false, error: `Report "${params.reportId}" not found! >.<` };
        }
        if (result.outcome === "dismissed") {
          set.status = 200;
          return {
            ok: true,
            dismissed: true,
            reason: "status_not_pending",
            current_status: result.current_status ?? null,
          };
        }
        if (result.outcome === "busy") {
          set.status = 409;
          return { ok: false, error: `Report "${params.reportId}" is currently locked by another verification run :c` };
        }
        if (result.outcome === "error") {
          set.status = 503;
          return {
            ok: false,
            report_id: result.report_id,
            error: result.error ?? "Verification failed; report remains pending :c",
          };
        }

        set.status = 200;
        return { ok: true, ...result };
      },
      { params: t.Object({ reportId: t.String() }), query: t.Object({ dry_run: t.Optional(t.String()) }) }
    );
