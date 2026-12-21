import fs from "fs";
import os from "os";
import path from "path";
import * as ort from "onnxruntime-node";
import sharp from "sharp";
import { downsizeForMl } from "./imageUtils";

export interface PreprocessConfig {
  input_size: number;
  imagenet_mean: [number, number, number];
  imagenet_std: [number, number, number];
  flood_classes: string[];
  veto_classes: string[];
}

export interface SegmentationDetection {
  label: string;
  confidence: number;
  bbox: [number, number, number, number];
}

export interface ClassifierResult {
  prediction: string;
  isFlood: boolean;
  isVetoed: boolean;
  confidence: number;
  confidencePercent: number;
  classProbabilities: Record<string, number>;
}

export interface SegmentationResult {
  waterDetected: boolean;
  waterConfidence: number;
  waterCoverageRatio: number;
  detectionsCount: number;
  detections: SegmentationDetection[];
  imageBuffer: Buffer;
  imageBase64: string;
  imageDataUrl: string;
  mimeType: "image/png";
}

export interface WaterSegmentationStats {
  waterDetected: boolean;
  waterConfidence: number;
  waterCoverageRatio: number;
  detections: SegmentationDetection[];
}

export interface ImageSignals {
  classProbabilities: Record<string, number>;
  prediction: string;
  clsConfidence: number;
  waterCoverageRatio: number;
  waterConfidence: number;
  waterDetected: boolean;
}

export interface FloodAnalysisResult {
  prediction: string;
  isFlood: boolean;
  isVetoed: boolean;
  confidence: number;
  confidencePercent: number;
  classProbabilities: Record<string, number>;
  segmentation: SegmentationResult;
}

export interface OnnxVerificationResult {
  ok: boolean;
  classifier: { loaded: boolean; modelPath: string; inputNames: readonly string[]; outputNames: readonly string[]; outputShape: readonly number[] };
  segmentation: { loaded: boolean; modelPath: string; inputNames: readonly string[]; outputNames: readonly string[]; outputShapes: readonly (readonly number[])[] };
}

const MODELS_DIR = path.resolve(process.cwd(), "models");
export const CLASSIFIER_MODEL_PATH = path.join(MODELS_DIR, "flood_classifier_ml", "floodclassifier_scene_cls.onnx");
export const CLASSIFIER_DATA_PATH = path.join(MODELS_DIR, "flood_classifier_ml", "floodclassifier_scene_cls.onnx.data");
export const CLASSIFIER_LABELS_PATH = path.join(MODELS_DIR, "flood_classifier_ml", "floodclassifier_labels.json");
export const CLASSIFIER_CONFIG_PATH = path.join(MODELS_DIR, "flood_classifier_ml", "floodclassifier_preprocess_config.json");
export const SEGMENTATION_MODEL_PATH = path.join(MODELS_DIR, "flood_water_segmentation", "flood_water_seg.onnx");

const SEG_INPUT_SIZE = 512;
const SEG_MASK_SIZE = 128;
const DEFAULT_CONF_THRESHOLD = 0.25;
const DEFAULT_IOU_THRESHOLD = 0.45;

let classifierSessionPromise: Promise<ort.InferenceSession> | null = null;
let segmentationSessionPromise: Promise<ort.InferenceSession> | null = null;
let cachedLabels: string[] | null = null;
let cachedConfig: PreprocessConfig | null = null;

const getClassifierLabels = (): string[] => (cachedLabels ??= JSON.parse(fs.readFileSync(CLASSIFIER_LABELS_PATH, "utf-8")) as string[]);
const getPreprocessConfig = (): PreprocessConfig => (cachedConfig ??= JSON.parse(fs.readFileSync(CLASSIFIER_CONFIG_PATH, "utf-8")) as PreprocessConfig);

function resolveThreadCount(envName: string, fallback: number): number {
  const parsed = Number(process.env[envName]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function buildSessionOptions(): ort.InferenceSession.SessionOptions {
  const cpuCount = Math.max(1, os.cpus().length || 1);
  // remember this is for the threads used by the onnx, so it works better.
  return {
    intraOpNumThreads: resolveThreadCount("ORT_INTRA_OP_THREADS", Math.min(4, cpuCount)),
    interOpNumThreads: resolveThreadCount("ORT_INTER_OP_THREADS", 1),
  };
}

export function getClassifierSession(): Promise<ort.InferenceSession> {
  if (!classifierSessionPromise) {
    classifierSessionPromise = (async () => {
      if (!fs.existsSync(CLASSIFIER_MODEL_PATH)) throw new Error(`Classifier ONNX model not found: ${CLASSIFIER_MODEL_PATH}`);

      const options = buildSessionOptions();
      if (fs.existsSync(CLASSIFIER_DATA_PATH)) {
        options.externalData = [{ path: "flood_scene_cls.onnx.data", data: fs.readFileSync(CLASSIFIER_DATA_PATH) }];
      }

      return ort.InferenceSession.create(CLASSIFIER_MODEL_PATH, options);
    })().catch((err) => {
      classifierSessionPromise = null;
      throw err;
    });
  }
  return classifierSessionPromise;
}

export function getSegmentationSession(): Promise<ort.InferenceSession> {
  if (!segmentationSessionPromise) {
    segmentationSessionPromise = (async () => {
      if (!fs.existsSync(SEGMENTATION_MODEL_PATH)) throw new Error(`Segmentation ONNX model not found: ${SEGMENTATION_MODEL_PATH}`);
      return ort.InferenceSession.create(SEGMENTATION_MODEL_PATH, buildSessionOptions());
    })().catch((err) => {
      segmentationSessionPromise = null;
      throw err;
    });
  }
  return segmentationSessionPromise;
}

async function resolveImageBuffer(imageInput: Buffer | string): Promise<Buffer> {
  if (Buffer.isBuffer(imageInput)) return imageInput;
  if (!fs.existsSync(imageInput)) throw new Error(`Image file not found: ${imageInput}`);
  return fs.readFileSync(imageInput);
}

function softmax(logits: Float32Array): number[] {
  let maxLogit = -Infinity;
  for (let i = 0; i < logits.length; i++) if (logits[i] > maxLogit) maxLogit = logits[i];
  const exps = new Array<number>(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    exps[i] = Math.exp(logits[i] - maxLogit);
    sum += exps[i];
  }
  return exps.map((e) => e / sum);
}

// some func i found somewher, if im not mistaken the job is to: calculate intersectin ove union of two boxes, each box is represented by [x1, y1, x2, y2] coordinates
// ok, so uhm, what is that for? in object detection, this can help us to filter out overlapping boxes!! 
function iou(a: [number, number, number, number], b: [number, number, number, number]): number {
  const interArea = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const union = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]) + Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]) - interArea;
  return union > 0 ? interArea / union : 0;
}

interface RawSegCandidate {
  box512: [number, number, number, number];
  confidence: number;
  maskCoeffs: Float32Array;
}

function nonMaxSuppression(candidates: RawSegCandidate[], iouThreshold: number): RawSegCandidate[] {
  const kept: RawSegCandidate[] = [];
  for (const cand of [...candidates].sort((a, b) => b.confidence - a.confidence)) {
    if (!kept.some((prev) => iou(cand.box512, prev.box512) > iouThreshold)) kept.push(cand);
  }
  return kept;
}

export async function verifyOnnxModels(): Promise<OnnxVerificationResult> {
  const clsSize = getPreprocessConfig().input_size;
  const [clsSession, segSession] = await Promise.all([getClassifierSession(), getSegmentationSession()]);

  const clsDummy = new ort.Tensor("float32", new Float32Array(3 * clsSize * clsSize), [1, 3, clsSize, clsSize]);
  const clsOut = await clsSession.run({ [clsSession.inputNames[0]]: clsDummy });

  const segDummy = new ort.Tensor("float32", new Float32Array(3 * SEG_INPUT_SIZE * SEG_INPUT_SIZE), [1, 3, SEG_INPUT_SIZE, SEG_INPUT_SIZE]);
  const segOut = await segSession.run({ [segSession.inputNames[0]]: segDummy });

  return {
    ok: true,
    classifier: { loaded: true, modelPath: CLASSIFIER_MODEL_PATH, inputNames: clsSession.inputNames, outputNames: clsSession.outputNames, outputShape: clsOut[clsSession.outputNames[0]].dims },
    segmentation: { loaded: true, modelPath: SEGMENTATION_MODEL_PATH, inputNames: segSession.inputNames, outputNames: segSession.outputNames, outputShapes: segSession.outputNames.map((n) => segOut[n].dims) },
  };
}

export async function runFloodClassifier(imageInput: Buffer | string): Promise<ClassifierResult> {
  const imageBuffer = await resolveImageBuffer(imageInput);
  const config = getPreprocessConfig();
  const labels = getClassifierLabels();
  const session = await getClassifierSession();
  const size = config.input_size;

  const { data: rgb } = await sharp(imageBuffer).rotate().removeAlpha().resize(size, size, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });

  const planeSize = size * size;
  const floatData = new Float32Array(3 * planeSize);
  const [meanR, meanG, meanB] = config.imagenet_mean;
  const [stdR, stdG, stdB] = config.imagenet_std;

  for (let i = 0; i < planeSize; i++) {
    floatData[i] = (rgb[i * 3] / 255 - meanR) / stdR;
    floatData[planeSize + i] = (rgb[i * 3 + 1] / 255 - meanG) / stdG;
    floatData[2 * planeSize + i] = (rgb[i * 3 + 2] / 255 - meanB) / stdB;
  }

  const inputTensor = new ort.Tensor("float32", floatData, [1, 3, size, size]);
  const outputs = await session.run({ [session.inputNames[0]]: inputTensor });
  const probs = softmax(outputs[session.outputNames[0]].data as Float32Array);

  const classProbabilities: Record<string, number> = {};
  let bestIdx = 0;
  for (let i = 0; i < probs.length; i++) {
    classProbabilities[labels[i] ?? `class_${i}`] = probs[i];
    if (probs[i] > probs[bestIdx]) bestIdx = i;
  }

  const prediction = labels[bestIdx] ?? `class_${bestIdx}`;
  const confidence = probs[bestIdx] ?? 0;
  return {
    prediction,
    isFlood: config.flood_classes.includes(prediction),
    isVetoed: config.veto_classes.includes(prediction),
    confidence,
    confidencePercent: Number((confidence * 100).toFixed(2)),
    classProbabilities,
  };
}

interface ComputedWaterMask extends WaterSegmentationStats {
  origRgb: Buffer;
  origWidth: number;
  origHeight: number;
  activeMask: Buffer;
  resizedW: number;
  resizedH: number;
}

async function computeWaterMaskInternal(
  imageInput: Buffer | string,
  options?: { confThreshold?: number; iouThreshold?: number }
): Promise<ComputedWaterMask> {
  const confThreshold = options?.confThreshold ?? DEFAULT_CONF_THRESHOLD;
  const iouThreshold = options?.iouThreshold ?? DEFAULT_IOU_THRESHOLD;

  const rawBuffer = await resolveImageBuffer(imageInput);
  const { data: origRgb, info: origInfo } = await sharp(rawBuffer).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const origWidth = origInfo.width;
  const origHeight = origInfo.height;

  const scale = Math.min(SEG_INPUT_SIZE / origWidth, SEG_INPUT_SIZE / origHeight);
  const resizedW = Math.max(1, Math.round(origWidth * scale));
  const resizedH = Math.max(1, Math.round(origHeight * scale));
  const padLeft = Math.floor((SEG_INPUT_SIZE - resizedW) / 2);
  const padTop = Math.floor((SEG_INPUT_SIZE - resizedH) / 2);

  const { data: letterboxRgb } = await sharp(origRgb, { raw: { width: origWidth, height: origHeight, channels: 3 } })
    .resize(resizedW, resizedH, { fit: "fill" })
    .extend({ top: padTop, bottom: SEG_INPUT_SIZE - resizedH - padTop, left: padLeft, right: SEG_INPUT_SIZE - resizedW - padLeft, background: { r: 114, g: 114, b: 114 } })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const planeSize = SEG_INPUT_SIZE * SEG_INPUT_SIZE;
  const floatInput = new Float32Array(3 * planeSize);
  for (let i = 0; i < planeSize; i++) {
    floatInput[i] = letterboxRgb[i * 3] / 255;
    floatInput[planeSize + i] = letterboxRgb[i * 3 + 1] / 255;
    floatInput[2 * planeSize + i] = letterboxRgb[i * 3 + 2] / 255;
  }

  const session = await getSegmentationSession();
  const outputs = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", floatInput, [1, 3, SEG_INPUT_SIZE, SEG_INPUT_SIZE]) });
  const out0 = outputs[session.outputNames[0]];
  const out1 = outputs[session.outputNames[1]];
  const out0Data = out0.data as Float32Array;
  const protoData = out1.data as Float32Array;

  const numChannels = out0.dims[1];
  const numAnchors = out0.dims[2];
  const numMaskCoeffs = out1.dims[1];
  const protoH = out1.dims[2];
  const protoW = out1.dims[3];
  const protoPlane = protoH * protoW;

  const candidates: RawSegCandidate[] = [];
  for (let i = 0; i < numAnchors; i++) {
    const score = out0Data[4 * numAnchors + i];
    if (score < confThreshold) continue;
    const cx = out0Data[i];
    const cy = out0Data[numAnchors + i];
    const w = out0Data[2 * numAnchors + i];
    const h = out0Data[3 * numAnchors + i];
    const maskCoeffs = new Float32Array(numMaskCoeffs);
    for (let k = 0; k < numMaskCoeffs && 5 + k < numChannels; k++) maskCoeffs[k] = out0Data[(5 + k) * numAnchors + i];
    candidates.push({ box512: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], confidence: score, maskCoeffs });
  }

  const kept = nonMaxSuppression(candidates, iouThreshold);
  const clamp = (v: number, max: number) => Number(Math.max(0, Math.min(max, v)).toFixed(2));
  const detections: SegmentationDetection[] = kept.map((det) => ({
    label: "water",
    confidence: det.confidence,
    bbox: [
      clamp((det.box512[0] - padLeft) / scale, origWidth),
      clamp((det.box512[1] - padTop) / scale, origHeight),
      clamp((det.box512[2] - padLeft) / scale, origWidth),
      clamp((det.box512[3] - padTop) / scale, origHeight),
    ],
  }));

  const combinedMask128 = new Uint8Array(protoPlane);
  const maskScale = SEG_MASK_SIZE / SEG_INPUT_SIZE;
  for (const det of kept) {
    const mx1 = Math.max(0, Math.floor(det.box512[0] * maskScale));
    const my1 = Math.max(0, Math.floor(det.box512[1] * maskScale));
    const mx2 = Math.min(protoW - 1, Math.ceil(det.box512[2] * maskScale));
    const my2 = Math.min(protoH - 1, Math.ceil(det.box512[3] * maskScale));
    for (let y = my1; y <= my2; y++) {
      for (let x = mx1; x <= mx2; x++) {
        const idx = y * protoW + x;
        let logit = 0;
        for (let k = 0; k < numMaskCoeffs; k++) logit += det.maskCoeffs[k] * protoData[k * protoPlane + idx];
        const val = Math.round((1 / (1 + Math.exp(-logit))) * 255);
        if (val > combinedMask128[idx]) combinedMask128[idx] = val;
      }
    }
  }

  // this func is for resizing the mask to 512x512 and then extracting the active region of interest, which is the resized image area!!
  const mask512 = await sharp(combinedMask128, { raw: { width: protoW, height: protoH, channels: 1 } }).resize(SEG_INPUT_SIZE, SEG_INPUT_SIZE, { fit: "fill", kernel: "cubic" }).raw().toBuffer();
  const activeMask = await sharp(mask512, { raw: { width: SEG_INPUT_SIZE, height: SEG_INPUT_SIZE, channels: 1 } }).extract({ left: padLeft, top: padTop, width: resizedW, height: resizedH }).raw().toBuffer();

  const activeTotalPixels = resizedW * resizedH;
  let activeWaterPixels = 0;
  for (let i = 0; i < activeTotalPixels; i++) if (activeMask[i] >= 128) activeWaterPixels++;

  return {
    waterDetected: detections.length > 0 && activeWaterPixels > 0,
    waterConfidence: detections.length > 0 ? Math.max(...detections.map((d) => d.confidence)) : 0,
    waterCoverageRatio: activeTotalPixels > 0 ? activeWaterPixels / activeTotalPixels : 0,
    detections,
    origRgb,
    origWidth,
    origHeight,
    activeMask,
    resizedW,
    resizedH,
  };
}

export async function computeWaterSegmentation(imageInput: Buffer | string, options?: { confThreshold?: number; iouThreshold?: number }): Promise<WaterSegmentationStats> {
  const { waterDetected, waterConfidence, waterCoverageRatio, detections } = await computeWaterMaskInternal(imageInput, options);
  return { waterDetected, waterConfidence, waterCoverageRatio, detections };
}

export async function runFloodWaterSegmentation(imageInput: Buffer | string, options?: { confThreshold?: number; iouThreshold?: number }): Promise<SegmentationResult> {
  const { origRgb, origWidth, origHeight, activeMask, resizedW, resizedH, detections, waterConfidence } = await computeWaterMaskInternal(imageInput, options);
  const { data: fullMask } = await sharp(activeMask, { raw: { width: resizedW, height: resizedH, channels: 1 } }).resize(origWidth, origHeight, { fit: "fill", kernel: "cubic" }).raw().toBuffer({ resolveWithObject: true });

  const totalPixels = origWidth * origHeight;
  const overlayRgba = Buffer.alloc(totalPixels * 4);
  let waterPixels = 0;
  for (let i = 0; i < totalPixels; i++) {
    if (fullMask[i] < 128) continue;
    waterPixels++;
    const o = i * 4;
    overlayRgba[o] = 0;
    overlayRgba[o + 1] = 168;
    overlayRgba[o + 2] = 255;
    overlayRgba[o + 3] = 120;
  }

  const segmentedPng = await sharp(origRgb, { raw: { width: origWidth, height: origHeight, channels: 3 } })
    .composite([{ input: overlayRgba, raw: { width: origWidth, height: origHeight, channels: 4 } }])
    .png()
    .toBuffer();
  const imageBase64 = segmentedPng.toString("base64");

  return {
    waterDetected: detections.length > 0 && waterPixels > 0,
    waterConfidence,
    waterCoverageRatio: totalPixels > 0 ? waterPixels / totalPixels : 0,
    detectionsCount: detections.length,
    detections,
    imageBuffer: segmentedPng,
    imageBase64,
    imageDataUrl: `data:image/png;base64,${imageBase64}`,
    mimeType: "image/png",
  };
}

export async function analyzeImageSignals(buffer: Buffer): Promise<ImageSignals> {
  const mlBuffer = await downsizeForMl(buffer);
  const [cls, seg] = await Promise.all([runFloodClassifier(mlBuffer), computeWaterSegmentation(mlBuffer)]);
  return {
    classProbabilities: cls.classProbabilities,
    prediction: cls.prediction,
    clsConfidence: cls.confidence,
    waterCoverageRatio: seg.waterCoverageRatio,
    waterConfidence: seg.waterConfidence,
    waterDetected: seg.waterDetected,
  };
}

export async function analyzeFloodImage(imageInput: Buffer | string, options?: { confThreshold?: number; iouThreshold?: number }): Promise<FloodAnalysisResult> {
  const imageBuffer = await resolveImageBuffer(imageInput);
  const [classification, segmentation] = await Promise.all([runFloodClassifier(imageBuffer), runFloodWaterSegmentation(imageBuffer, options)]);
  return {
    prediction: classification.prediction,
    isFlood: classification.isFlood,
    isVetoed: classification.isVetoed,
    confidence: classification.confidence,
    confidencePercent: classification.confidencePercent,
    classProbabilities: classification.classProbabilities,
    segmentation,
  };
}
