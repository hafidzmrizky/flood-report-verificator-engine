import { checkFirestoreConnection, loadServiceAccount, type FirestoreHealthResult, type ServiceAccountMetadata } from "./services/firebase";
import { resolveMediaBinary } from "./services/video";

export const checkFirebaseServiceAccountPath = (): ServiceAccountMetadata => loadServiceAccount().serviceAccount;

export const checkTrustedSecretKey = (): string => {
  const key = process.env.TRUSTED_SECRET_KEY;
  if (!key || key.trim().length < 16) throw new Error("TRUSTED_SECRET_KEY must be defined in secret/.env and be at least 16 characters long.");
  return key;
};

export const checkGoogleAiApiKey = (): string => {
  const key = process.env.GOOGLE_AI_APIKEY;
  if (!key || key.trim().length === 0) throw new Error("GOOGLE_AI_APIKEY must be defined in secret/.env.");
  return key;
};

export const checkFfmpegAvailable = (): void => {
  const ffmpegBin = resolveMediaBinary("ffmpeg", process.env.FFMPEG_PATH);
  const result = Bun.spawnSync([ffmpegBin, "-version"], { stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`ffmpeg binary "${ffmpegBin}" is unavailable or failed to execute (${result.stderr.toString()}). Install ffmpeg or set FFMPEG_PATH.`);
};

export const checkStorageBucketWarning = (): void => {
  if (!process.env.FIREBASE_STORAGE_BUCKET) console.warn("⚠️  FIREBASE_STORAGE_BUCKET is not set in secret/.env; falling back to default bucket.");
};

export const runStartupChecks = (): ServiceAccountMetadata => {
  const serviceAccount = checkFirebaseServiceAccountPath();
  checkTrustedSecretKey();
  checkGoogleAiApiKey();
  checkFfmpegAvailable();
  checkStorageBucketWarning();
  return serviceAccount;
};

export const tryFirebasePermission = async (): Promise<FirestoreHealthResult> => {
  const result = await checkFirestoreConnection();
  if (!result.ok) {
    throw new Error(`Firestore connection check failed (${result.errorCode ?? "unknown"}): ${result.errorMessage ?? "Unknown error"}`);
  }
  return result;
};
