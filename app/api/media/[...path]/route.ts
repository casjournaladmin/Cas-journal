import { NextResponse } from "next/server";

import { parseRangeHeader } from "@/lib/editorial/article-pdf-stream";
import { getStorageAdapter } from "@/lib/storage/adapter";
import { assertSafeObjectPath } from "@/lib/storage/upload-token";

export const runtime = "nodejs";

const PUBLIC_BUCKET = "published-articles";

async function servePublicMedia(
  request: Request,
  rawSegments: string[],
  isHead: boolean,
): Promise<Response> {
  if (!rawSegments || rawSegments.length === 0) {
    return NextResponse.json({ error: "Media not found." }, { status: 404 });
  }

  let objectPath: string;
  try {
    const decoded = rawSegments.map((seg) => decodeURIComponent(seg));
    objectPath = assertSafeObjectPath(PUBLIC_BUCKET, decoded.join("/"));
  } catch {
    return NextResponse.json({ error: "Invalid media path." }, { status: 400 });
  }

  const storage = getStorageAdapter();
  const info = await storage.stat(PUBLIC_BUCKET, objectPath);
  if (!info) {
    return NextResponse.json({ error: "Media not found." }, { status: 404 });
  }

  const lastModifiedMs = Math.floor(info.updatedAt.getTime() / 1000) * 1000;
  const etag = `"${info.sizeBytes}-${lastModifiedMs}"`;

  const commonHeaders: Record<string, string> = {
    ETag: etag,
    "Last-Modified": new Date(lastModifiedMs).toUTCString(),
    "Cache-Control": "public, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };

  // Conditional request: If-None-Match
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) {
    const normalized = ifNoneMatch.trim().replace(/^W\//, "");
    if (normalized === etag || ifNoneMatch.includes(etag)) {
      return new Response(null, { status: 304, headers: commonHeaders });
    }
  }

  // Conditional request: If-Modified-Since
  const ifModifiedSince = request.headers.get("if-modified-since");
  if (ifModifiedSince) {
    const clientTime = new Date(ifModifiedSince).getTime();
    if (!Number.isNaN(clientTime) && clientTime >= lastModifiedMs) {
      return new Response(null, { status: 304, headers: commonHeaders });
    }
  }

  if (isHead) {
    return new Response(null, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Type": info.mimeType,
        "Content-Length": String(info.sizeBytes),
      },
    });
  }

  const rangeHeader = request.headers.get("range");
  let parsedRange: { start: number; end: number } | undefined;

  if (rangeHeader && info.sizeBytes > 0) {
    const result = parseRangeHeader(rangeHeader, info.sizeBytes);
    if (result === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: {
          ...commonHeaders,
          "Content-Range": `bytes */${info.sizeBytes}`,
        },
      });
    }
    if (result !== "invalid") {
      parsedRange = result;
    }
  }

  const streamResult = await storage.openRangeStream(
    PUBLIC_BUCKET,
    objectPath,
    parsedRange,
  );
  if (!streamResult) {
    return NextResponse.json({ error: "Media not found." }, { status: 404 });
  }

  return new Response(streamResult.stream, {
    status: streamResult.status,
    headers: {
      ...commonHeaders,
      "Content-Type": streamResult.contentType,
      "Content-Length": String(streamResult.contentLength),
      ...(streamResult.contentRange
        ? { "Content-Range": streamResult.contentRange }
        : {}),
    },
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  return servePublicMedia(request, path, false);
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  return servePublicMedia(request, path, true);
}
