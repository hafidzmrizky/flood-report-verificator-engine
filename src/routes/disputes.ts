import { Elysia, t } from "elysia";
import type { DisputeService, DisputeStatus, ResolveDisputeOutcome } from "../disputes/service";

const ALLOWED_STATUSES = new Set(["open", "overturned", "upheld", "dismissed", "all"]);

function mapDisputeOutcomeResponse(result: ResolveDisputeOutcome, set: { status?: number | string }) {
  if (result.outcome === "not_found") {
    set.status = 404;
    return { ok: false, error: `Dispute "${result.uid}" on report "${result.report_id}" was not found.` };
  }
  if (result.outcome === "already_resolved") {
    set.status = 409;
    return {
      ok: false,
      error: `Dispute is already resolved (status: "${result.current_status}"). Pass force=true to override.`,
      current_status: result.current_status,
    };
  }
  if (result.outcome === "invalid_input") {
    set.status = 400;
    return { ok: false, error: result.error ?? "Invalid dispute resolution input." };
  }
  if (result.outcome === "error") {
    set.status = 503;
    return {
      ok: false,
      report_id: result.report_id,
      uid: result.uid,
      error: result.error ?? "Dispute recheck failed.",
    };
  }

  set.status = 200;
  return { ok: true, ...result };
}

export const createDisputesRoutes = (getDisputes: () => DisputeService) =>
  new Elysia()
    .get(
      "/disputes",
      async ({ query, set }) => {
        const rawStatus = query.status ?? "open";
        if (!ALLOWED_STATUSES.has(rawStatus)) {
          set.status = 400;
          return { ok: false, error: `Invalid status filter "${rawStatus}".` };
        }
        const limit = query.limit ? Number(query.limit) : 50;
        const items = await getDisputes().listDisputes({ status: rawStatus as DisputeStatus | "all", limit: Number.isFinite(limit) ? limit : 50 });

        return {
          ok: true,
          status_filter: rawStatus,
          count: items.length,
          disputes: items.map(({ dispute, report }) => ({
            ...dispute,
            report: report
              ? {
                id: report.id,
                status: report.status ?? null,
                public_visible: report.public_visible ?? false,
                hazard_type: report.hazard_type ?? null,
                severity: report.severity ?? null,
                location: report.location ?? null,
                confidence_score: report.confidence_score ?? null,
                verification: report.verification ?? null,
              }
              : null,
          })),
        };
      },
      { query: t.Object({ status: t.Optional(t.String()), limit: t.Optional(t.String()) }) }
    )
    .post(
      "/disputes/recheck-open",
      async ({ query }) => {
        const dryRun = query.dry_run === "true";
        const limit = query.limit ? Number(query.limit) : 20;
        const summary = await getDisputes().recheckOpenDisputes({ dryRun, limit: Number.isFinite(limit) ? limit : 20 });
        return { ok: true, dry_run: dryRun, ...summary };
      },
      { query: t.Object({ dry_run: t.Optional(t.String()), limit: t.Optional(t.String()) }) }
    )
    .get(
      "/disputes/:reportId",
      async ({ params, set }) => {
        const res = await getDisputes().getReportDisputes(params.reportId);
        if (!res.found) {
          set.status = 404;
          return { ok: false, error: `Report "${params.reportId}" not found.` };
        }
        return {
          ok: true,
          report: res.report,
          count: res.disputes.length,
          disputes: res.disputes,
        };
      },
      { params: t.Object({ reportId: t.String() }) }
    )
    .post(
      "/disputes/:reportId/:uid/recheck",
      async ({ params, query, set }) => {
        const result = await getDisputes().recheckDispute({ reportId: params.reportId, uid: params.uid, dryRun: query.dry_run === "true", force: query.force === "true" });
        return mapDisputeOutcomeResponse(result, set);
      },
      { params: t.Object({ reportId: t.String(), uid: t.String() }), query: t.Object({ dry_run: t.Optional(t.String()), force: t.Optional(t.String()) }) }
    )
    .post(
      "/disputes/:reportId/:uid/resolve",
      async ({ params, body, set }) => {
        const result = await getDisputes().resolveDispute({ reportId: params.reportId, uid: params.uid, action: body.action, reviewerName: body.reviewer_name, note: body.note, detectedHazards: body.detected_hazards, force: body.force });
        return mapDisputeOutcomeResponse(result, set);
      },
      {
        params: t.Object({ reportId: t.String(), uid: t.String() }),
        body: t.Object({
          action: t.Union([t.Literal("approve"), t.Literal("reject"), t.Literal("dismiss")]),
          reviewer_name: t.Optional(t.String()),
          note: t.Optional(t.String()),
          detected_hazards: t.Optional(t.Array(t.String())),
          force: t.Optional(t.Boolean()),
        }),
      }
    );
