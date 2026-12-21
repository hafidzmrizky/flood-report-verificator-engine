import { Elysia, t } from "elysia";
import { checkUniversitiMalayaZone } from "../services/geofence";
import { analyzeFloodImage } from "../services/ml";

export const analyzeRoutes = new Elysia().post(
  "/analyze",
  async ({ body, set }) => {
    try {
      const imageBuffer = Buffer.from(await body.image.arrayBuffer());
      const analysis = await analyzeFloodImage(imageBuffer);
      const hasCoords = body.latitude !== undefined && body.latitude !== "" && body.longitude !== undefined && body.longitude !== "";
      const geofence = hasCoords ? checkUniversitiMalayaZone(Number(body.latitude), Number(body.longitude)) : null;

      return {
        prediction: analysis.prediction,
        isFlood: analysis.isFlood,
        isVetoed: analysis.isVetoed,
        confidence: analysis.confidence,
        confidencePercent: analysis.confidencePercent,
        classProbabilities: analysis.classProbabilities,
        segmentation: {
          waterDetected: analysis.segmentation.waterDetected,
          waterConfidence: analysis.segmentation.waterConfidence,
          waterCoverageRatio: analysis.segmentation.waterCoverageRatio,
          detectionsCount: analysis.segmentation.detectionsCount,
          detections: analysis.segmentation.detections,
          mimeType: analysis.segmentation.mimeType,
          imageDataUrl: analysis.segmentation.imageDataUrl,
        },
        geofence,
      };
    } catch (err: unknown) {
      set.status = 400;
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  { body: t.Object({ image: t.File(), latitude: t.Optional(t.String()), longitude: t.Optional(t.String()) }) }
);
