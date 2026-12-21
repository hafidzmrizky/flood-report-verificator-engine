import { Elysia } from "elysia";
import { config } from "dotenv";
import { checkFirebaseServiceAccountPath, runStartupChecks } from "./checks";
import { createDisputeService, FirestoreDisputeRepository, type DisputeService } from "./disputes/service";
import { createRoutes } from "./routes";
import { GeminiVerificationLlm } from "./services/gemini";
import { analyzeImageSignals } from "./services/ml";
import { findNearestSafeSpot } from "./services/safeSpots";
import { downloadReportMedia } from "./services/storage";
import { assessLiveness, extractFrames, probeVideo } from "./services/video";
import { VERIFICATION_CONFIG } from "./verification/config";
import { createVerificationCronPlugin, getCronScheduleInfo } from "./verification/cron";
import { createVerificationEngine, type VerificationEngine } from "./verification/engine";
import { FirestoreVerificationRepository } from "./verification/repository";

config({ path: "secret/.env" });

const serviceAccount = checkFirebaseServiceAccountPath();

export const createDefaultVerificationEngine = (): VerificationEngine =>
  createVerificationEngine({
    repo: new FirestoreVerificationRepository(),
    llm: new GeminiVerificationLlm(),
    media: { downloadReportMedia, assessLiveness },
    ml: { analyzeImageSignals },
    safeSpots: { findNearestSafeSpot: (lat, lng) => findNearestSafeSpot(lat, lng) },
  });

export const createDefaultDisputeService = (): DisputeService =>
  createDisputeService({
    repo: new FirestoreDisputeRepository(),
    llm: new GeminiVerificationLlm(),
    media: { downloadReportMedia, probeVideo, extractFrames },
    safeSpots: { findNearestSafeSpot: (lat, lng) => findNearestSafeSpot(lat, lng) },
  });

export interface CreateAppOptions {
  engine?: VerificationEngine;
  disputes?: DisputeService;
  enableCron?: boolean;
}

export function createApp(opts: CreateAppOptions = {}) {
  let defaultEngine: VerificationEngine | null = null;
  let defaultDisputes: DisputeService | null = null;
  const getEngine = () => opts.engine ?? (defaultEngine ??= createDefaultVerificationEngine());
  const getDisputes = () => opts.disputes ?? (defaultDisputes ??= createDefaultDisputeService());

  const baseApp = new Elysia().use(createRoutes({ serviceAccount, getEngine, getDisputes }));
  return opts.enableCron ? baseApp.use(createVerificationCronPlugin(getEngine)) : baseApp;
}

export const app = createApp();

if (import.meta.main) {
  runStartupChecks();
  const mainApp = createApp({ enableCron: VERIFICATION_CONFIG.cronEnabled });
  mainApp.listen(process.env.PORT || 3000, () => {
    console.log(`🦊 | ElysiaJS - Flood Verificator Engine API - Running on ${mainApp.server?.hostname}:${mainApp.server?.port}`);
    console.log(`🚪 | Total Endpoint(s): ${mainApp.routes.length}`);
    if (VERIFICATION_CONFIG.cronEnabled) {
      const cronInfo = getCronScheduleInfo();
      console.log(`Cron [${cronInfo.name}] active (${cronInfo.pattern}, tz=${cronInfo.timezone}) | Next runs: ${cronInfo.next_runs.join(", ")}`);
    }
  });
}
