import sharp, { type Sharp } from "sharp";
import { VERIFICATION_CONFIG } from "../verification/config";

async function resizeLongEdge(
  input: Buffer,
  maxEdge: number
): Promise<Sharp> {
  const oriented = sharp(input).rotate().removeAlpha();
  const meta = await oriented.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;

  if (width > maxEdge || height > maxEdge) {
    return oriented.resize({
      width: maxEdge,
      height: maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    });
  }
  return oriented;
}

export async function downsizeForMl(
  input: Buffer,
  maxEdge = VERIFICATION_CONFIG.mlLongEdgePx
): Promise<Buffer> {
  const pipeline = await resizeLongEdge(input, maxEdge);
  return pipeline.png().toBuffer();
}

export async function downsizeForGemini(
  input: Buffer,
  maxEdge = VERIFICATION_CONFIG.geminiLongEdgePx,
  quality = VERIFICATION_CONFIG.geminiJpegQuality
): Promise<Buffer> {
  const pipeline = await resizeLongEdge(input, maxEdge);
  return pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
}

export async function dHash64(input: Buffer): Promise<bigint> {
  const { data } = await sharp(input)
    .rotate()
    .grayscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let hash = 0n;
  let bit = 0n;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x++) {
      const left = data[rowOffset + x];
      const right = data[rowOffset + x + 1];
      if (left > right) {
        hash |= 1n << bit;
      }
      bit++;
    }
  }
  return hash;
}

export function hamming(a: bigint, b: bigint): number {
  let xor = a ^ b;
  let count = 0;
  while (xor > 0n) {
    count += Number(xor & 1n);
    xor >>= 1n;
  }
  return count;
}

export async function grayThumb64(input: Buffer): Promise<Uint8Array> {
  const { data } = await sharp(input)
    .rotate()
    .grayscale()
    .resize(64, 64, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(
      `Cannot compute cuz mismatched or empty arrays (${a.length} vs ${b.length}).`
    );
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}
