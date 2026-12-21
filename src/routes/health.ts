import { Elysia } from "elysia";
import type { ServiceAccountMetadata } from "../services/firebase";
import { checkFirestoreConnection } from "../services/firebase";
import { verifyOnnxModels } from "../services/ml";

export const createHealthRoutes = (serviceAccount: ServiceAccountMetadata) =>
  new Elysia()
    .get("/", () => "Hello Elysia")
    .get("/health", () => ({
      status: "ok",
      firebaseProjectId: serviceAccount.project_id,
      serviceAccountClient: serviceAccount.client_email,
    }))
    .get("/health/firestore", async ({ set }) => {
      const result = await checkFirestoreConnection();
      if (!result.ok) set.status = 503;
      return result;
    })
    .get("/health/models", async ({ set }) => {
      try {
        return await verifyOnnxModels();
      } catch (err: unknown) {
        set.status = 500;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
