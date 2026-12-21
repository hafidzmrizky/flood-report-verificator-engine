import fs from "fs";
import os from "os";
import path from "path";
import { VERIFICATION_CONFIG } from "../verification/config";
import { dHash64, grayThumb64, hamming, meanAbsDiff } from "./imageUtils";

export interface VideoProbeResult {
  duration_s: number;
  width: number;
  height: number;
  creation_time: Date | null;
}

export type LivenessStatus = "pass" | "suspicious" | "fail" | "unavailable";

export type LivenessHardFailCode =
  | "undecodable_video"
  | "video_too_short"
  | "video_too_long"
  | "video_too_small"
  | "static_video";

export type LivenessSoftFlag =
  | "abrupt_scene_changes"
  | "photo_video_mismatch"
  | "stale_media";

export interface LivenessAssessment {
  status: LivenessStatus;
  hard_fail_code: LivenessHardFailCode | null;
  soft_flags: LivenessSoftFlag[];
  duration_s: number | null;
  width: number | null;
  height: number | null;
  frame_count: number;
  motion_mean: number | null;
  min_photo_frame_hamming: number | null;
  creation_time: string | null;
  frames: Buffer[];
}

async function runCommandWithTimeout(
  args: string[],
  timeoutMs = VERIFICATION_CONFIG.ffmpegTimeoutMs,
): Promise<{ stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
      }
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${args[0]}`));
    }, timeoutMs);
  });

  try {
    const exitCode = await Promise.race([proc.exited, timeoutPromise]);
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timedOut) {
      throw new Error(`cmd timed out: ${args[0]}`);
    }
    if (exitCode !== 0) {
      throw new Error(
        `${args[0]} exited with code ${exitCode}: ${stderr.trim()}`,
      );
    }
    return { stdout, stderr };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function resolveMediaBinary(
  name: "ffmpeg" | "ffprobe",
  envOverride?: string,
): string {
  if (envOverride && envOverride.trim().length > 0) {
    return envOverride.trim();
  }
  const onPath = Bun.which(name);
  if (onPath) {
    return onPath;
  }
  const commonPaths = [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const candidate of commonPaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return name;
}

export async function probeVideo(videoPath: string): Promise<VideoProbeResult> {
  const ffprobeBin = resolveMediaBinary("ffprobe", process.env.FFPROBE_PATH);
  const { stdout } = await runCommandWithTimeout([
    ffprobeBin,
    "-v",
    "error",
    "-show_entries",
    "format=duration:format_tags=creation_time:stream=codec_type,width,height",
    "-of",
    "json",
    videoPath,
  ]);

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
    }>;
    format?: {
      duration?: string;
      tags?: { creation_time?: string };
    };
  };

  const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error("No valid video stream found.");
  }

  const duration = Number(parsed.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid video duration: ${parsed.format?.duration}`);
  }

  let creationTime: Date | null = null;
  const rawCreation = parsed.format?.tags?.creation_time;
  if (rawCreation) {
    const d = new Date(rawCreation);
    if (!Number.isNaN(d.getTime())) {
      creationTime = d;
    }
  }

  return {
    duration_s: duration,
    width: videoStream.width,
    height: videoStream.height,
    creation_time: creationTime,
  };
}

export async function extractFrames(
  videoPath: string,
  count: number,
  outDir: string,
  durationSec?: number,
): Promise<Buffer[]> {
  const ffmpegBin = resolveMediaBinary("ffmpeg", process.env.FFMPEG_PATH);
  const duration = durationSec ?? (await probeVideo(videoPath)).duration_s;

  fs.mkdirSync(outDir, { recursive: true });
  const frames: Buffer[] = [];
  const scaleFilter =
    "scale='if(gte(iw,ih),min(512,iw),-2)':'if(gte(iw,ih),-2,min(512,ih))'";

  for (let i = 0; i < count; i++) {
    const timestamp = Math.max(0, ((i + 0.5) * duration) / count);
    const outFile = path.join(
      outDir,
      `frame_${String(i).padStart(2, "0")}.jpg`,
    );
    await runCommandWithTimeout([
      ffmpegBin,
      "-v",
      "error",
      "-y",
      "-ss",
      timestamp.toFixed(3),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      scaleFilter,
      "-q:v",
      "4",
      outFile,
    ]);

    if (fs.existsSync(outFile)) {
      const buf = fs.readFileSync(outFile);
      if (buf.length > 0) {
        frames.push(buf);
      }
    }
  }

  return frames;
}

export async function assessLiveness(input: {
  videoPath?: string;
  photoBuffer?: Buffer;
  reportCreatedAt?: Date;
  workDir?: string;
}): Promise<LivenessAssessment> {
  if (!input.videoPath) {
    return {
      status: "unavailable",
      hard_fail_code: null,
      soft_flags: [],
      duration_s: null,
      width: null,
      height: null,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      creation_time: null,
      frames: [],
    };
  }

  let probe: VideoProbeResult;
  try {
    probe = await probeVideo(input.videoPath);
  } catch {
    return {
      status: "fail",
      hard_fail_code: "undecodable_video",
      soft_flags: [],
      duration_s: null,
      width: null,
      height: null,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      creation_time: null,
      frames: [],
    };
  }

  const baseInfo = {
    duration_s: Number(probe.duration_s.toFixed(3)),
    width: probe.width,
    height: probe.height,
    creation_time: probe.creation_time
      ? probe.creation_time.toISOString()
      : null,
  };

  if (probe.duration_s < VERIFICATION_CONFIG.minVideoDurationSec) {
    return {
      status: "fail",
      hard_fail_code: "video_too_short",
      soft_flags: [],
      ...baseInfo,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      frames: [],
    };
  }

  if (probe.duration_s > VERIFICATION_CONFIG.maxVideoDurationSec) {
    return {
      status: "fail",
      hard_fail_code: "video_too_long",
      soft_flags: [],
      ...baseInfo,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      frames: [],
    };
  }

  if (
    Math.min(probe.width, probe.height) <
    VERIFICATION_CONFIG.minVideoDimensionPx
  ) {
    return {
      status: "fail",
      hard_fail_code: "video_too_small",
      soft_flags: [],
      ...baseInfo,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      frames: [],
    };
  }

  const ownTemp = !input.workDir;
  const frameDir = input.workDir
    ? path.join(input.workDir, "frames")
    : fs.mkdtempSync(path.join(os.tmpdir(), "flood-frames-"));

  let frames: Buffer[] = [];
  try {
    frames = await extractFrames(
      input.videoPath,
      VERIFICATION_CONFIG.frameCount,
      frameDir,
      probe.duration_s,
    );
  } catch {
    return {
      status: "fail",
      hard_fail_code: "undecodable_video",
      soft_flags: [],
      ...baseInfo,
      frame_count: 0,
      motion_mean: null,
      min_photo_frame_hamming: null,
      frames: [],
    };
  } finally {
    if (ownTemp) {
      fs.rmSync(frameDir, { recursive: true, force: true });
    }
  }

  if (frames.length < 2) {
    return {
      status: "fail",
      hard_fail_code: "undecodable_video",
      soft_flags: [],
      ...baseInfo,
      frame_count: frames.length,
      motion_mean: null,
      min_photo_frame_hamming: null,
      frames,
    };
  }

  const thumbs = await Promise.all(frames.map((frame) => grayThumb64(frame)));
  const diffs: number[] = [];
  for (let i = 1; i < thumbs.length; i++) {
    diffs.push(meanAbsDiff(thumbs[i - 1], thumbs[i]));
  }
  const motionMean =
    diffs.reduce((sum, val) => sum + val, 0) / Math.max(1, diffs.length);

  if (motionMean < VERIFICATION_CONFIG.staticMotionThreshold) {
    return {
      status: "fail",
      hard_fail_code: "static_video",
      soft_flags: [],
      ...baseInfo,
      frame_count: frames.length,
      motion_mean: Number(motionMean.toFixed(3)),
      min_photo_frame_hamming: null,
      frames,
    };
  }

  const softFlags: LivenessSoftFlag[] = [];

  if (diffs.every((d) => d > VERIFICATION_CONFIG.abruptMotionThreshold)) {
    softFlags.push("abrupt_scene_changes");
  }

  let minHamming: number | null = null;
  if (input.photoBuffer) {
    const [photoHash, ...frameHashes] = await Promise.all([
      dHash64(input.photoBuffer),
      ...frames.map((frame) => dHash64(frame)),
    ]);
    minHamming = Math.min(...frameHashes.map((fh) => hamming(photoHash, fh)));
    if (minHamming > VERIFICATION_CONFIG.maxPhotoFrameHamming) {
      softFlags.push("photo_video_mismatch");
    }
  }

  if (probe.creation_time && input.reportCreatedAt) {
    const createdMs = input.reportCreatedAt.getTime();
    const mediaMs = probe.creation_time.getTime();
    const minValidMs =
      createdMs - VERIFICATION_CONFIG.staleBeforeReportHours * 60 * 60 * 1000;
    const maxValidMs =
      createdMs + VERIFICATION_CONFIG.staleAfterReportHours * 60 * 60 * 1000;
    if (mediaMs < minValidMs || mediaMs > maxValidMs) {
      softFlags.push("stale_media");
    }
  }

  return {
    status: softFlags.length > 0 ? "suspicious" : "pass",
    hard_fail_code: null,
    soft_flags: softFlags,
    ...baseInfo,
    frame_count: frames.length,
    motion_mean: Number(motionMean.toFixed(3)),
    min_photo_frame_hamming: minHamming,
    frames,
  };
}
