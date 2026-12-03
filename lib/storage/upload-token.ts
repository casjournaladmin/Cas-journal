import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

const ALLOWED_BUCKETS = new Set(["published-articles", "academic-private"]);

export interface LocalSignedUploadClaims {
  bucket: string;
  objectPath: string;
  maxSizeBytes: number;
  upsert: boolean;
  exp: number;
}

function getSigningKey(explicitSecret?: string): Buffer {
  const raw =
    explicitSecret?.trim() ||
    process.env.STORAGE_UPLOAD_SIGNING_SECRET?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    process.env.DATABASE_URL?.trim();

  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "STORAGE_UPLOAD_SIGNING_SECRET is required for local signed uploads in production.",
      );
    }
    return createHmac("sha256", "casjournals-local-dev-upload-key")
      .update("upload-token-v1")
      .digest();
  }

  return createHmac("sha256", raw).update("casjournals-upload-v1").digest();
}

export function assertSafeObjectPath(
  bucket: string,
  objectPath: string,
): string {
  if (!ALLOWED_BUCKETS.has(bucket)) {
    throw new Error(`Unsupported storage bucket: ${bucket}`);
  }
  if (!objectPath || objectPath.includes("\0") || objectPath.includes("\\")) {
    throw new Error("Invalid storage object path.");
  }
  const segments = objectPath.split("/");
  if (
    segments.length === 0 ||
    segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")
  ) {
    throw new Error("Path traversal detected in storage object path.");
  }
  return segments.join("/");
}

export function signLocalUploadToken(
  claims: Omit<LocalSignedUploadClaims, "exp"> & {
    expiresInSeconds?: number;
    exp?: number;
  },
  explicitSecret?: string,
): string {
  const safePath = assertSafeObjectPath(claims.bucket, claims.objectPath);
  const exp =
    claims.exp ?? Date.now() + (claims.expiresInSeconds ?? 15 * 60) * 1000;

  const payload: LocalSignedUploadClaims = {
    bucket: claims.bucket,
    objectPath: safePath,
    maxSizeBytes: claims.maxSizeBytes,
    upsert: Boolean(claims.upsert),
    exp,
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const key = getSigningKey(explicitSecret);
  const signature = createHmac("sha256", key)
    .update(encodedPayload)
    .digest("base64url");

  return `${encodedPayload}.${signature}`;
}

export function verifyLocalUploadToken(
  token: string,
  explicitSecret?: string,
): LocalSignedUploadClaims {
  if (!token || typeof token !== "string") {
    throw new Error("Missing upload token.");
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Malformed upload token.");
  }

  const [encodedPayload, receivedSig] = parts;
  const key = getSigningKey(explicitSecret);
  const expectedSig = createHmac("sha256", key)
    .update(encodedPayload)
    .digest("base64url");

  const receivedBuf = Buffer.from(receivedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    receivedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(receivedBuf, expectedBuf)
  ) {
    throw new Error("Invalid upload token signature.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    );
  } catch {
    throw new Error("Invalid upload token payload.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid upload token payload.");
  }

  const claims = parsed as Partial<LocalSignedUploadClaims>;
  if (
    typeof claims.bucket !== "string" ||
    typeof claims.objectPath !== "string" ||
    typeof claims.maxSizeBytes !== "number" ||
    !Number.isFinite(claims.maxSizeBytes) ||
    claims.maxSizeBytes <= 0 ||
    typeof claims.upsert !== "boolean" ||
    typeof claims.exp !== "number"
  ) {
    throw new Error("Incomplete upload token claims.");
  }

  if (Date.now() > claims.exp) {
    throw new Error("Upload token expired.");
  }

  const safePath = assertSafeObjectPath(claims.bucket, claims.objectPath);

  return {
    bucket: claims.bucket,
    objectPath: safePath,
    maxSizeBytes: claims.maxSizeBytes,
    upsert: claims.upsert,
    exp: claims.exp,
  };
}
