import fs from "fs";
import path from "path";
import firebase from "./firebase";
import { VERIFICATION_CONFIG } from "../verification/config";

export type MediaErrorCode =
  | "INVALID_STORAGE_PATH"
  | "MEDIA_TOO_LARGE"
  | "MEDIA_NOT_FOUND"
  | "STORAGE_DOWNLOAD_FAILED";

export class MediaDownloadError extends Error {
  constructor(
    public readonly code: MediaErrorCode,
    message: string
  ) {
    super(message);
    this.name = "MediaDownloadError";
  }
}

export interface DownloadedReportMedia {
  photo?: Buffer;
  videoPath?: string;
  missingPaths?: string[];
}

export function validateStoragePath(storagePath: string): string {
  const normalized = storagePath.trim();
  if (!normalized.startsWith("flood_reports/")) {
    throw new MediaDownloadError(
      "INVALID_STORAGE_PATH",
      `Storage path must start with "flood_reports/": ${storagePath}`
    );
  }
  if (normalized.includes("..")) {
    throw new MediaDownloadError(
      "INVALID_STORAGE_PATH",
      `Storage path must not contain "..": ${storagePath}`
    );
  }
  return normalized;
}

async function downloadFromStorage(
  storagePath: string,
  maxBytes: number,
  destinationPath: string
): Promise<void> {
  const validPath = validateStoragePath(storagePath);
  const bucket = firebase.storage().bucket(VERIFICATION_CONFIG.storageBucket);
  const file = bucket.file(validPath);

  let sizeBytes = 0;
  try {
    const [metadata] = await file.getMetadata();
    sizeBytes = Number(metadata.size ?? 0);
  } catch (err: unknown) {
    const gcsErr = err as { code?: number | string; message?: string };
    const message = err instanceof Error ? err.message : String(err);
    const isNotFound =
      gcsErr?.code === 404 ||
      gcsErr?.code === "404" ||
      message.includes("No such object");
    throw new MediaDownloadError(
      isNotFound ? "MEDIA_NOT_FOUND" : "STORAGE_DOWNLOAD_FAILED",
      `Failed to read metadata for "${validPath}": ${message}`
    );
  }

  if (sizeBytes > maxBytes) {
    throw new MediaDownloadError(
      "MEDIA_TOO_LARGE",
      `Media "${validPath}" exceeds max size (${sizeBytes} > ${maxBytes} bytes).`
    );
  }

  try {
    await file.download({ destination: destinationPath });
  } catch (err: unknown) {
    throw new MediaDownloadError(
      "STORAGE_DOWNLOAD_FAILED",
      `Failed to download "${validPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function downloadReportMedia(
  report: {
    photo_storage_path?: string | null;
    video_storage_path?: string | null;
  },
  workDir: string
): Promise<DownloadedReportMedia> {
  fs.mkdirSync(workDir, { recursive: true });
  const result: DownloadedReportMedia = {};
  const missingPaths: string[] = [];
  let firstNotFoundError: MediaDownloadError | null = null;

  if (report.photo_storage_path) {
    const ext = path.extname(report.photo_storage_path) || ".jpg";
    const photoPath = path.join(workDir, `photo${ext}`);
    try {
      await downloadFromStorage(
        report.photo_storage_path,
        VERIFICATION_CONFIG.maxPhotoBytes,
        photoPath
      );
      result.photo = fs.readFileSync(photoPath);
    } catch (err: unknown) {
      if (err instanceof MediaDownloadError && err.code === "MEDIA_NOT_FOUND") {
        missingPaths.push(report.photo_storage_path);
        firstNotFoundError ??= err;
      } else {
        throw err;
      }
    }
  }

  if (report.video_storage_path) {
    const ext = path.extname(report.video_storage_path) || ".mp4";
    const videoPath = path.join(workDir, `video${ext}`);
    try {
      await downloadFromStorage(
        report.video_storage_path,
        VERIFICATION_CONFIG.maxVideoBytes,
        videoPath
      );
      result.videoPath = videoPath;
    } catch (err: unknown) {
      if (err instanceof MediaDownloadError && err.code === "MEDIA_NOT_FOUND") {
        missingPaths.push(report.video_storage_path);
        firstNotFoundError ??= err;
      } else {
        throw err;
      }
    }
  }

  if (!result.photo && !result.videoPath && firstNotFoundError) {
    throw firstNotFoundError;
  }

  if (missingPaths.length > 0) {
    result.missingPaths = missingPaths;
    console.warn("Some media paths were not found in storage (0.0)? :", {
      missingPaths,
    });
  }

  return result;
}
