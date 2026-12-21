import { Elysia } from "elysia";
import type { DisputeService } from "../disputes/service";
import { extractTrustedSecretFromHeaders, isTrustedSecretValid } from "../middleware/trustedSecret";
import type { ServiceAccountMetadata } from "../services/firebase";
import type { VerificationEngine } from "../verification/engine";
import { analyzeRoutes } from "./analyze";
import { createDisputesRoutes } from "./disputes";
import { geofenceRoutes } from "./geofence";
import { createHealthRoutes } from "./health";
import { createVerifyRoutes } from "./verify";

export interface RouteDeps {
  serviceAccount: ServiceAccountMetadata;
  getEngine: () => VerificationEngine;
  getDisputes: () => DisputeService;
}

const isProtectedPath = (pathname: string) =>
  pathname === "/analyze" || pathname.startsWith("/verify") || pathname === "/disputes" || pathname.startsWith("/disputes/");

export const createRoutes = ({ serviceAccount, getEngine, getDisputes }: RouteDeps) =>
  new Elysia()
    .use(createHealthRoutes(serviceAccount))
    .use(geofenceRoutes)
    .onRequest(({ request, set }) => {
      if (!isProtectedPath(new URL(request.url).pathname)) return;
      if (!isTrustedSecretValid(extractTrustedSecretFromHeaders(request.headers))) {
        set.status = 401;
        return new Response(JSON.stringify({ ok: false, error: "Invalid or missing trusted secret key." }), { status: 401, headers: { "Content-Type": "application/json" } });
      }
    })
    .guard(
      {
        beforeHandle({ request, set }) {
          if (!isTrustedSecretValid(extractTrustedSecretFromHeaders(request.headers))) {
            set.status = 401;
            return { ok: false, error: "Invalid or missing trusted secret key." };
          }
        },
      },
      (protectedApp) => protectedApp.use(analyzeRoutes).use(createVerifyRoutes(getEngine)).use(createDisputesRoutes(getDisputes))
    );
