import { NextResponse } from "next/server";

import { getStorageDriver, LocalStorageAdapter } from "@/lib/storage/adapter";
import { verifyLocalUploadToken } from "@/lib/storage/upload-token";

export const runtime = "nodejs";

async function readBodyWithLimit(
  request: Request,
  maxSizeBytes: number,
): Promise<Buffer> {
  if (!request.body) {
    return Buffer.alloc(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxSizeBytes) {
        await reader.cancel();
        throw new Error("PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export async function PUT(request: Request) {
  if (getStorageDriver() !== "local") {
    return NextResponse.json(
      { error: "Local storage upload route is disabled." },
      { status: 404 },
    );
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";

  let claims;
  try {
    claims = verifyLocalUploadToken(token);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Invalid upload authorization.";
    const status = message.toLowerCase().includes("expired") ? 401 : 403;
    return NextResponse.json({ error: message }, { status });
  }

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > claims.maxSizeBytes) {
    return NextResponse.json(
      {
        error: `Upload exceeds maximum permitted size of ${claims.maxSizeBytes} bytes.`,
      },
      { status: 413 },
    );
  }

  let bodyBuffer: Buffer;
  try {
    bodyBuffer = await readBodyWithLimit(request, claims.maxSizeBytes);
  } catch (err) {
    if (err instanceof Error && err.message === "PAYLOAD_TOO_LARGE") {
      return NextResponse.json(
        {
          error: `Upload exceeds maximum permitted size of ${claims.maxSizeBytes} bytes.`,
        },
        { status: 413 },
      );
    }
    return NextResponse.json(
      { error: "Failed to read upload body." },
      { status: 400 },
    );
  }

  if (bodyBuffer.length === 0) {
    return NextResponse.json(
      { error: "Upload body cannot be empty." },
      { status: 400 },
    );
  }

  try {
    const storage = new LocalStorageAdapter();
    await storage.upload(claims.bucket, claims.objectPath, bodyBuffer, {
      contentType:
        request.headers.get("content-type") || "application/octet-stream",
      upsert: claims.upsert,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      return NextResponse.json(
        { error: "Object already exists at target path." },
        { status: 409 },
      );
    }
    console.error("[/api/storage/upload] Write error:", err);
    return NextResponse.json(
      { error: "Failed to persist uploaded file." },
      { status: 500 },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      bucket: claims.bucket,
      objectPath: claims.objectPath,
      sizeBytes: bodyBuffer.length,
    },
    { status: 200 },
  );
}
