import crypto from "crypto";

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function extractTrustedSecretFromHeaders(headers: Headers): string | null {
  const direct = headers.get("x-trusted-secret");
  if (direct && direct.length > 0) {
    return direct;
  }

  const auth = headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }

  return null;
}

export function isTrustedSecretValid(
  provided: string | null | undefined,
  expected = process.env.TRUSTED_SECRET_KEY
): boolean {
  if (!provided || !expected || expected.length === 0) {
    return false;
  }
  const providedDigest = sha256(provided);
  const expectedDigest = sha256(expected);
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}
