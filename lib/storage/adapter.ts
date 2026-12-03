import "server-only";

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  encodeObjectPathForUrl,
  extractPublishedArticleObjectPath,
  getStorageDriver,
  inferMimeTypeFromPath,
  resolvePublicMediaUrl,
  type StorageDriver,
} from "@/lib/storage/media-url";
import {
  assertSafeObjectPath,
  signLocalUploadToken,
} from "@/lib/storage/upload-token";

export {
  encodeObjectPathForUrl,
  extractPublishedArticleObjectPath,
  getStorageDriver,
  inferMimeTypeFromPath,
  resolvePublicMediaUrl,
  type StorageDriver,
};

export type StorageUploadBody = Buffer | Uint8Array | ArrayBuffer | Blob | File;

export interface StorageUploadOptions {
  contentType?: string;
  upsert?: boolean;
  duplex?: "half";
}

export interface StorageObjectStat {
  name: string;
  sizeBytes: number;
  mimeType: string;
  updatedAt: Date;
}

export interface StorageDownloadResult {
  stream: ReadableStream<Uint8Array>;
  sizeBytes: number;
  contentType: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface StorageRangeStreamResult {
  stream: ReadableStream<Uint8Array>;
  status: 200 | 206;
  contentLength: number;
  totalSizeBytes: number | null;
  contentRange?: string;
  contentType: string;
  etag?: string;
  lastModified?: Date;
}

export interface StorageSignedUploadResult {
  signedUrl: string;
  token: string;
  path: string;
}

export interface StorageAdapter {
  readonly driver: StorageDriver;
  upload(
    bucket: string,
    objectPath: string,
    body: StorageUploadBody,
    options?: StorageUploadOptions,
  ): Promise<void>;
  download(
    bucket: string,
    objectPath: string,
  ): Promise<StorageDownloadResult | null>;
  openRangeStream(
    bucket: string,
    objectPath: string,
    range?: { start: number; end: number },
  ): Promise<StorageRangeStreamResult | null>;
  stat(bucket: string, objectPath: string): Promise<StorageObjectStat | null>;
  exists(bucket: string, objectPath: string): Promise<boolean>;
  remove(bucket: string, objectPaths: string[]): Promise<void>;
  getPublicUrl(bucket: string, objectPath: string): string;
  createSignedUrl(
    bucket: string,
    objectPath: string,
    expiresInSeconds?: number,
  ): Promise<string | null>;
  createSignedUploadUrl(
    bucket: string,
    objectPath: string,
    options?: {
      upsert?: boolean;
      maxSizeBytes?: number;
      expiresInSeconds?: number;
    },
  ): Promise<StorageSignedUploadResult>;
}

export function getLocalStorageRoot(): string {
  return process.env.LOCAL_STORAGE_ROOT?.trim() || "/data/casjournals-storage";
}

async function toBuffer(body: StorageUploadBody): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  // Blob or File
  const ab = await body.arrayBuffer();
  return Buffer.from(ab);
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly driver: StorageDriver = "local";
  private readonly rootDir: string;
  private readonly signingSecret?: string;

  constructor(options?: { rootDir?: string; signingSecret?: string }) {
    this.rootDir = path.resolve(
      /* turbopackIgnore: true */ options?.rootDir ?? getLocalStorageRoot(),
    );
    this.signingSecret = options?.signingSecret;
  }

  resolveObjectFilePath(bucket: string, objectPath: string): string {
    const safePath = assertSafeObjectPath(bucket, objectPath);
    const bucketRoot = path.resolve(
      /* turbopackIgnore: true */ this.rootDir,
      bucket,
    );
    const resolved = path.resolve(
      /* turbopackIgnore: true */ bucketRoot,
      ...safePath.split("/"),
    );
    if (!resolved.startsWith(`${bucketRoot}${path.sep}`)) {
      throw new Error("Storage path escapes bucket boundary.");
    }
    return resolved;
  }

  private async verifyExistingFileBoundary(
    bucket: string,
    targetPath: string,
  ): Promise<string> {
    const bucketRoot = path.resolve(
      /* turbopackIgnore: true */ this.rootDir,
      bucket,
    );
    const [realBucketRoot, realTarget] = await Promise.all([
      realpath(/* turbopackIgnore: true */ bucketRoot),
      realpath(/* turbopackIgnore: true */ targetPath),
    ]);
    if (!realTarget.startsWith(`${realBucketRoot}${path.sep}`)) {
      throw new Error("Resolved storage symlink escapes bucket boundary.");
    }
    return realTarget;
  }

  async upload(
    bucket: string,
    objectPath: string,
    body: StorageUploadBody,
    options?: StorageUploadOptions,
  ): Promise<void> {
    const destPath = this.resolveObjectFilePath(bucket, objectPath);
    const dir = path.dirname(destPath);
    await mkdir(dir, { recursive: true });
    const buffer = await toBuffer(body);
    const upsert = options?.upsert ?? false;

    if (!upsert) {
      // Exclusive write prevents silent overwrites
      await writeFile(destPath, buffer, { flag: "wx", mode: 0o640 });
      return;
    }

    // Atomic overwrite via temp file + rename
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, buffer, { flag: "wx", mode: 0o640 });
    try {
      await rename(tmpPath, destPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async stat(
    bucket: string,
    objectPath: string,
  ): Promise<StorageObjectStat | null> {
    const filePath = this.resolveObjectFilePath(bucket, objectPath);
    try {
      const realTarget = await this.verifyExistingFileBoundary(
        bucket,
        filePath,
      );
      const info = await stat(realTarget);
      if (!info.isFile()) return null;
      return {
        name: path.basename(objectPath),
        sizeBytes: info.size,
        mimeType: inferMimeTypeFromPath(objectPath),
        updatedAt: info.mtime,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw err;
    }
  }

  async exists(bucket: string, objectPath: string): Promise<boolean> {
    const info = await this.stat(bucket, objectPath);
    return info !== null;
  }

  async download(
    bucket: string,
    objectPath: string,
  ): Promise<StorageDownloadResult | null> {
    const filePath = this.resolveObjectFilePath(bucket, objectPath);
    try {
      const realTarget = await this.verifyExistingFileBoundary(
        bucket,
        filePath,
      );
      const info = await stat(realTarget);
      if (!info.isFile()) return null;

      const nodeStream = createReadStream(realTarget);
      const webStream = Readable.toWeb(
        nodeStream,
      ) as unknown as ReadableStream<Uint8Array>;

      return {
        stream: webStream,
        sizeBytes: info.size,
        contentType: inferMimeTypeFromPath(objectPath),
        arrayBuffer: async () => {
          const buf = await readFile(realTarget);
          return buf.buffer.slice(
            buf.byteOffset,
            buf.byteOffset + buf.byteLength,
          );
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw err;
    }
  }

  async openRangeStream(
    bucket: string,
    objectPath: string,
    range?: { start: number; end: number },
  ): Promise<StorageRangeStreamResult | null> {
    const filePath = this.resolveObjectFilePath(bucket, objectPath);
    try {
      const realTarget = await this.verifyExistingFileBoundary(
        bucket,
        filePath,
      );
      const info = await stat(realTarget);
      if (!info.isFile()) return null;

      const contentType = inferMimeTypeFromPath(objectPath);
      const etag = `"${info.size}-${Math.floor(info.mtimeMs)}"`;

      if (range) {
        const clampedEnd = Math.min(range.end, info.size - 1);
        const nodeStream = createReadStream(realTarget, {
          start: range.start,
          end: clampedEnd,
        });
        const webStream = Readable.toWeb(
          nodeStream,
        ) as unknown as ReadableStream<Uint8Array>;
        const contentLength = clampedEnd - range.start + 1;
        return {
          stream: webStream,
          status: 206,
          contentLength,
          totalSizeBytes: info.size,
          contentRange: `bytes ${range.start}-${clampedEnd}/${info.size}`,
          contentType,
          etag,
          lastModified: info.mtime,
        };
      }

      const nodeStream = createReadStream(realTarget);
      const webStream = Readable.toWeb(
        nodeStream,
      ) as unknown as ReadableStream<Uint8Array>;
      return {
        stream: webStream,
        status: 200,
        contentLength: info.size,
        totalSizeBytes: info.size,
        contentType,
        etag,
        lastModified: info.mtime,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw err;
    }
  }

  async remove(bucket: string, objectPaths: string[]): Promise<void> {
    for (const objectPath of objectPaths) {
      if (!objectPath) continue;
      const filePath = this.resolveObjectFilePath(bucket, objectPath);
      try {
        await unlink(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
      }
    }
  }

  getPublicUrl(bucket: string, objectPath: string): string {
    if (bucket !== "published-articles") {
      throw new Error(
        `Public URLs are only permitted for 'published-articles', not '${bucket}'.`,
      );
    }
    const safePath = assertSafeObjectPath(bucket, objectPath);
    return `/api/media/${encodeObjectPathForUrl(safePath)}`;
  }

  async createSignedUrl(
    bucket: string,
    objectPath: string,
  ): Promise<string | null> {
    if (bucket === "published-articles") {
      return this.getPublicUrl(bucket, objectPath);
    }
    // Private local files are streamed directly through authenticated route handlers
    return null;
  }

  async createSignedUploadUrl(
    bucket: string,
    objectPath: string,
    options?: {
      upsert?: boolean;
      maxSizeBytes?: number;
      expiresInSeconds?: number;
    },
  ): Promise<StorageSignedUploadResult> {
    const safePath = assertSafeObjectPath(bucket, objectPath);
    const token = signLocalUploadToken(
      {
        bucket,
        objectPath: safePath,
        maxSizeBytes: options?.maxSizeBytes ?? 35 * 1024 * 1024,
        upsert: options?.upsert ?? false,
        expiresInSeconds: options?.expiresInSeconds ?? 15 * 60,
      },
      this.signingSecret,
    );
    return {
      signedUrl: `/api/storage/upload?token=${encodeURIComponent(token)}`,
      token,
      path: safePath,
    };
  }
}

function getSupabaseStorageEnv() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !secretKey) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required for STORAGE_DRIVER=supabase.",
    );
  }
  return { url, secretKey };
}

function hasSupabaseStorageEnv() {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() &&
    process.env.SUPABASE_SECRET_KEY?.trim(),
  );
}

export class SupabaseStorageAdapter implements StorageAdapter {
  readonly driver: StorageDriver = "supabase";

  async upload(
    bucket: string,
    objectPath: string,
    body: StorageUploadBody,
    options?: StorageUploadOptions,
  ): Promise<void> {
    const { url, secretKey } = getSupabaseStorageEnv();
    const payload = await toBuffer(body);
    const res = await fetch(
      `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPathForUrl(objectPath)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
          "Content-Type":
            options?.contentType || inferMimeTypeFromPath(objectPath),
          "x-upsert": options?.upsert ? "true" : "false",
        },
        body: new Uint8Array(payload),
      },
    );
    if (!res.ok) {
      throw new Error(await res.text());
    }
  }

  async stat(
    bucket: string,
    objectPath: string,
  ): Promise<StorageObjectStat | null> {
    const { url, secretKey } = getSupabaseStorageEnv();
    const parts = objectPath.split("/");
    const fileName = parts.pop() ?? "";
    const folder = parts.join("/");

    const res = await fetch(
      `${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prefix: folder,
          search: fileName,
          limit: 10,
        }),
      },
    );
    if (!res.ok) {
      throw new Error(await res.text());
    }
    const data = (await res.json()) as Array<{
      name: string;
      updated_at?: string;
      metadata?: Record<string, unknown>;
    }>;
    const match = data?.find((item) => item.name === fileName);
    if (!match) return null;

    const meta = (match.metadata ?? {}) as Record<string, unknown>;
    const sizeBytes =
      typeof meta.size === "number"
        ? meta.size
        : typeof meta.size === "string"
          ? Number(meta.size)
          : 0;
    const mimeType =
      typeof meta.mimetype === "string" && meta.mimetype
        ? meta.mimetype
        : inferMimeTypeFromPath(objectPath);

    return {
      name: match.name,
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      mimeType,
      updatedAt: match.updated_at ? new Date(match.updated_at) : new Date(),
    };
  }

  async exists(bucket: string, objectPath: string): Promise<boolean> {
    const info = await this.stat(bucket, objectPath);
    return info !== null;
  }

  async download(
    bucket: string,
    objectPath: string,
  ): Promise<StorageDownloadResult | null> {
    const { url, secretKey } = getSupabaseStorageEnv();
    const res = await fetch(
      `${url}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeObjectPathForUrl(objectPath)}`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
        },
        cache: "no-store",
      },
    );
    if (!res.ok || !res.body) return null;
    const buffer = await res.arrayBuffer();
    const contentType =
      res.headers.get("content-type") || inferMimeTypeFromPath(objectPath);

    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(buffer));
          controller.close();
        },
      }),
      sizeBytes: buffer.byteLength,
      contentType,
      arrayBuffer: async () => buffer,
    };
  }

  async openRangeStream(
    bucket: string,
    objectPath: string,
    range?: { start: number; end: number },
  ): Promise<StorageRangeStreamResult | null> {
    if (bucket === "published-articles" && hasSupabaseStorageEnv()) {
      try {
        const { url: supabaseUrl } = getSupabaseStorageEnv();
        const publicUrl = `${supabaseUrl}/storage/v1/object/public/${bucket}/${encodeObjectPathForUrl(objectPath)}`;
        const headers: Record<string, string> = {};
        if (range) {
          headers["Range"] = `bytes=${range.start}-${range.end}`;
        }
        const upstreamRes = await fetch(publicUrl, {
          headers,
          cache: "no-store",
        });

        if (upstreamRes.ok && upstreamRes.body) {
          const contentType =
            upstreamRes.headers.get("content-type") ||
            inferMimeTypeFromPath(objectPath);

          if (upstreamRes.status === 206) {
            const contentLengthHeader =
              upstreamRes.headers.get("content-length");
            const contentRange =
              upstreamRes.headers.get("content-range") ?? undefined;
            const totalMatch = contentRange?.match(/\/(\d+)$/);
            return {
              stream: upstreamRes.body,
              status: 206,
              contentLength: contentLengthHeader
                ? Number(contentLengthHeader)
                : range
                  ? range.end - range.start + 1
                  : 0,
              totalSizeBytes: totalMatch ? Number(totalMatch[1]) : null,
              contentRange,
              contentType,
            };
          }

          if (range) {
            const fullBuffer = await upstreamRes.arrayBuffer();
            const sliced = fullBuffer.slice(range.start, range.end + 1);
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(sliced));
                controller.close();
              },
            });
            return {
              stream,
              status: 206,
              contentLength: sliced.byteLength,
              totalSizeBytes: fullBuffer.byteLength,
              contentRange: `bytes ${range.start}-${range.end}/${fullBuffer.byteLength}`,
              contentType,
            };
          }

          const contentLengthHeader = upstreamRes.headers.get("content-length");
          const size = contentLengthHeader ? Number(contentLengthHeader) : 0;
          return {
            stream: upstreamRes.body,
            status: 200,
            contentLength: size,
            totalSizeBytes: contentLengthHeader ? size : null,
            contentType,
          };
        }
      } catch {
        // Fall through to authenticated download
      }
    }

    const downloaded = await this.download(bucket, objectPath);
    if (!downloaded) return null;

    if (range) {
      const fullBuffer = await downloaded.arrayBuffer();
      const clampedEnd = Math.min(range.end, fullBuffer.byteLength - 1);
      const sliced = fullBuffer.slice(range.start, clampedEnd + 1);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(sliced));
          controller.close();
        },
      });
      return {
        stream,
        status: 206,
        contentLength: sliced.byteLength,
        totalSizeBytes: fullBuffer.byteLength,
        contentRange: `bytes ${range.start}-${clampedEnd}/${fullBuffer.byteLength}`,
        contentType: downloaded.contentType,
      };
    }

    return {
      stream: downloaded.stream,
      status: 200,
      contentLength: downloaded.sizeBytes,
      totalSizeBytes: downloaded.sizeBytes,
      contentType: downloaded.contentType,
    };
  }

  async remove(bucket: string, objectPaths: string[]): Promise<void> {
    const validPaths = objectPaths.filter(Boolean);
    if (validPaths.length === 0) return;
    const { url, secretKey } = getSupabaseStorageEnv();
    const res = await fetch(
      `${url}/storage/v1/object/${encodeURIComponent(bucket)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prefixes: validPaths }),
      },
    );
    if (!res.ok) {
      throw new Error(await res.text());
    }
  }

  getPublicUrl(bucket: string, objectPath: string): string {
    const { url } = getSupabaseStorageEnv();
    return `${url}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodeObjectPathForUrl(objectPath)}`;
  }

  async createSignedUrl(
    bucket: string,
    objectPath: string,
    expiresInSeconds = 60,
  ): Promise<string | null> {
    const { url, secretKey } = getSupabaseStorageEnv();
    const res = await fetch(
      `${url}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodeObjectPathForUrl(objectPath)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: expiresInSeconds }),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { signedURL?: string };
    if (!data?.signedURL) return null;
    return data.signedURL.startsWith("http")
      ? data.signedURL
      : `${url}/storage/v1${data.signedURL}`;
  }

  async createSignedUploadUrl(
    bucket: string,
    objectPath: string,
    options?: { upsert?: boolean },
  ): Promise<StorageSignedUploadResult> {
    const { url, secretKey } = getSupabaseStorageEnv();
    const res = await fetch(
      `${url}/storage/v1/object/upload/sign/${encodeURIComponent(bucket)}/${encodeObjectPathForUrl(objectPath)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secretKey}`,
          apikey: secretKey,
          "Content-Type": "application/json",
          "x-upsert": options?.upsert ? "true" : "false",
        },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      throw new Error(await res.text());
    }
    const data = (await res.json()) as { url?: string; token?: string };
    if (!data?.url) {
      throw new Error("Failed to create signed upload URL.");
    }
    const fullUrl = data.url.startsWith("http")
      ? data.url
      : `${url}/storage/v1${data.url}`;
    const parsed = new URL(fullUrl);
    return {
      signedUrl: fullUrl,
      token: data.token ?? parsed.searchParams.get("token") ?? "",
      path: objectPath,
    };
  }
}

export function getStorageAdapter(): StorageAdapter {
  if (getStorageDriver() === "local") {
    return new LocalStorageAdapter();
  }
  return new SupabaseStorageAdapter();
}
