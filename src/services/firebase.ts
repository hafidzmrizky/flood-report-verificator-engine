import fs from "fs";
import path from "path";
import { config } from "dotenv";
import firebase from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";

config({ path: "secret/.env" });

export const DEFAULT_FIRESTORE_DATABASE_ID = "sgp-1";

export interface ServiceAccountMetadata {
  type: string;
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface FirestoreHealthResult {
  ok: boolean;
  projectId: string | null;
  databaseId: string;
  collections?: string[];
  errorCode?: number | string;
  errorMessage?: string;
}

export function getFirestoreDatabaseId(): string {
  return process.env.FIRESTORE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID;
}

export function loadServiceAccount(
  serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
): { absolutePath: string; serviceAccount: ServiceAccountMetadata } {
  if (!serviceAccountPath) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_PATH is not defined in secret/.env."
    );
  }

  const absolutePath = path.resolve(process.cwd(), serviceAccountPath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(
      `FIREBASE_SERVICE_ACCOUNT_PATH does not exist: ${absolutePath}`
    );
  }

  const raw = fs.readFileSync(absolutePath, "utf-8");
  const parsed = JSON.parse(raw) as Partial<ServiceAccountMetadata>;

  if (
    parsed.type !== "service_account" ||
    !parsed.project_id ||
    !parsed.client_email ||
    !parsed.private_key
  ) {
    throw new Error(
      `Invalid Firebase service account JSON at ${absolutePath}: missing required fields (type, project_id, client_email, private_key).`
    );
  }

  return {
    absolutePath,
    serviceAccount: parsed as ServiceAccountMetadata,
  };
}

let initializedProjectId: string | null = null;

export function getFirebaseApp(): firebase.app.App {
  if (firebase.apps.length > 0) {
    return firebase.app();
  }

  const { serviceAccount } = loadServiceAccount();
  initializedProjectId = serviceAccount.project_id;

  const appOptions: firebase.AppOptions = {
    credential: firebase.credential.cert(
      serviceAccount as unknown as firebase.ServiceAccount
    ),
  };

  if (process.env.FIREBASE_STORAGE_BUCKET) {
    appOptions.storageBucket = process.env.FIREBASE_STORAGE_BUCKET;
  }

  return firebase.initializeApp(appOptions);
}

export function getFirestoreDb(
  databaseId = getFirestoreDatabaseId()
): firebase.firestore.Firestore {
  const app = getFirebaseApp();
  return getFirestore(app as unknown as Parameters<typeof getFirestore>[0], databaseId);
}

export async function checkFirestoreConnection(
  databaseId = getFirestoreDatabaseId()
): Promise<FirestoreHealthResult> {
  try {
    const firestoreDb = getFirestoreDb(databaseId);
    const collections = await firestoreDb.listCollections();
    return {
      ok: true,
      projectId: initializedProjectId ?? (getFirebaseApp().options.projectId ?? null),
      databaseId,
      collections: collections.map((col) => col.id),
    };
  } catch (err: unknown) {
    const error = err as { code?: number | string; message?: string };
    return {
      ok: false,
      projectId: initializedProjectId,
      databaseId,
      errorCode: error?.code,
      errorMessage: error?.message ?? String(err),
    };
  }
}

if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
  getFirebaseApp();
}

export const db =
  firebase.apps.length > 0 ? getFirestoreDb(getFirestoreDatabaseId()) : null;
export default firebase;
