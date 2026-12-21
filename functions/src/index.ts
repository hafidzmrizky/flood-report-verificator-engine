import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import {
  processReportLifecycle,
  sweepStaleAndSubsidedReports,
} from "./reportLifecycle.js";
import { triggerReportVerification } from "./verifyTrigger.js";

const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || "sgp-1";
const REGION = "asia-southeast1";

function getDb() {
  const app = getApps().length > 0 ? getApp() : initializeApp();
  return getFirestore(app, DATABASE_ID);
}

export const onFloodReportCreated = onDocumentCreated(
  {
    document: "flood_reports/{reportId}",
    database: DATABASE_ID,
    region: REGION,
    timeoutSeconds: 180,
    retry: false,
  },
  async (event) => {
    const reportId = event.params.reportId;
    const data = event.data?.data();

    await triggerReportVerification({
      reportId,
      status: data?.status,
      logger,
    });
  }
);

export const onFloodSubsidedVoteCreated = onDocumentCreated(
  {
    document: "flood_reports/{reportId}/disputes/{uid}",
    database: DATABASE_ID,
    region: REGION,
    timeoutSeconds: 60,
    retry: false,
  },
  async (event) => {
    const reportId = event.params.reportId;
    const data = event.data?.data();
    if (data?.reason !== "flood_subsided") {
      logger.info("Skipping lifecycle check: dispute is not flood_subsided", {
        reportId,
        uid: event.params.uid,
        reason: data?.reason ?? null,
      });
      return;
    }

    await processReportLifecycle({
      db: getDb(),
      reportId,
      logger,
    });
  }
);

export const checkStaleAndSubsidedReports = onSchedule(
  {
    schedule: "every 30 minutes",
    timeZone: "Asia/Kuala_Lumpur",
    region: REGION,
    timeoutSeconds: 120,
  },
  async () => {
    const summary = await sweepStaleAndSubsidedReports({
      db: getDb(),
      logger,
    });

    logger.info("Stale & subsided flood report sweep completed!", {
      scanned: summary.scanned,
      transitioned_to_subsiding: summary.transitioned_to_subsiding,
      transitioned_to_resolved: summary.transitioned_to_resolved,
      unchanged: summary.unchanged,
      errors: summary.errors,
    });
  }
);
