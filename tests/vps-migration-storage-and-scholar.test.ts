import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  GET as mediaGet,
  HEAD as mediaHead,
} from "@/app/api/media/[...path]/route";
import { PUT as localUploadPut } from "@/app/api/storage/upload/route";
import {
  evaluateIfRange,
  parseRangeHeader,
} from "@/lib/editorial/article-pdf-stream";
import { LocalStorageAdapter } from "@/lib/storage/adapter";
import {
  extractPublishedArticleObjectPath,
  resolvePublicMediaUrl,
} from "@/lib/storage/media-url";
import {
  signLocalUploadToken,
  verifyLocalUploadToken,
} from "@/lib/storage/upload-token";
import { shouldRefreshSupabaseSession } from "@/lib/supabase/proxy";
import nextConfig from "@/next.config";

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

test("LocalStorageAdapter supports upload, stat, download, range streaming, upsert, and remove", async () => {
  const rootDir = createTempDir("cas-local-storage-");
  try {
    const adapter = new LocalStorageAdapter({
      rootDir,
      signingSecret: "unit-test-secret",
    });

    const pdfBytes = Buffer.from(
      "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
      "latin1",
    );
    const objectPath = "published-legacy/cjmr/sample-paper.pdf";

    await adapter.upload("published-articles", objectPath, pdfBytes, {
      contentType: "application/pdf",
      upsert: false,
    });

    // Duplicate upload with upsert: false fails with EEXIST
    await assert.rejects(
      () =>
        adapter.upload("published-articles", objectPath, pdfBytes, {
          upsert: false,
        }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EEXIST",
    );

    // Atomic overwrite with upsert: true succeeds
    const updatedPdf = Buffer.concat([pdfBytes, Buffer.from("\n%v2\n")]);
    await adapter.upload("published-articles", objectPath, updatedPdf, {
      upsert: true,
    });

    assert.equal(await adapter.exists("published-articles", objectPath), true);
    const info = await adapter.stat("published-articles", objectPath);
    assert.ok(info);
    assert.equal(info.sizeBytes, updatedPdf.length);
    assert.equal(info.mimeType, "application/pdf");

    // Full download
    const downloaded = await adapter.download("published-articles", objectPath);
    assert.ok(downloaded);
    const fullBytes = await readStreamToBuffer(downloaded.stream);
    assert.deepEqual(fullBytes, updatedPdf);

    // Native byte-range streaming (HTTP 206 slice)
    const rangeResult = await adapter.openRangeStream(
      "published-articles",
      objectPath,
      { start: 0, end: 7 },
    );
    assert.ok(rangeResult);
    assert.equal(rangeResult.status, 206);
    assert.equal(rangeResult.contentLength, 8);
    assert.equal(rangeResult.contentRange, `bytes 0-7/${updatedPdf.length}`);
    const sliceBuf = await readStreamToBuffer(rangeResult.stream);
    assert.equal(sliceBuf.toString("latin1"), "%PDF-1.7");

    // Public URL mapping
    assert.equal(
      adapter.getPublicUrl("published-articles", objectPath),
      "/api/media/published-legacy/cjmr/sample-paper.pdf",
    );
    assert.throws(() =>
      adapter.getPublicUrl("academic-private", "journal/1/secret.docx"),
    );

    // Remove & verify cleanup
    await adapter.remove("published-articles", [objectPath]);
    assert.equal(await adapter.exists("published-articles", objectPath), false);
    // Removing missing path is idempotent
    await adapter.remove("published-articles", [objectPath]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("LocalStorageAdapter blocks path traversal and symlink escapes", async () => {
  const rootDir = createTempDir("cas-local-traversal-");
  const outsideFile = path.join(rootDir, "secret-outside.txt");
  writeFileSync(outsideFile, "TOP_SECRET");

  try {
    const adapter = new LocalStorageAdapter({ rootDir });

    const maliciousPaths = [
      "../secret-outside.txt",
      "published-legacy/../../secret-outside.txt",
      "a/./b.pdf",
      "/etc/passwd",
      "bad\\backslash.pdf",
      "null\0byte.pdf",
      "",
    ];

    for (const badPath of maliciousPaths) {
      assert.throws(
        () => adapter.resolveObjectFilePath("published-articles", badPath),
        `Expected path traversal rejection for: ${JSON.stringify(badPath)}`,
      );
    }

    assert.throws(() =>
      adapter.resolveObjectFilePath("unknown-bucket", "file.pdf"),
    );

    // Symlink escape guard
    const bucketDir = path.join(rootDir, "published-articles");
    await adapter.upload("published-articles", "seed/ok.txt", Buffer.from("x"));
    const symlinkPath = path.join(bucketDir, "seed", "escape.txt");
    symlinkSync(outsideFile, symlinkPath);

    await assert.rejects(
      () => adapter.stat("published-articles", "seed/escape.txt"),
      /symlink escapes bucket boundary/i,
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("HMAC upload tokens and /api/storage/upload route handle valid, expired, tampered, duplicate, and oversized PUTs", async () => {
  const rootDir = createTempDir("cas-local-upload-route-");
  const prevDriver = process.env.STORAGE_DRIVER;
  const prevRoot = process.env.LOCAL_STORAGE_ROOT;
  const prevSecret = process.env.STORAGE_UPLOAD_SIGNING_SECRET;

  process.env.STORAGE_DRIVER = "local";
  process.env.LOCAL_STORAGE_ROOT = rootDir;
  process.env.STORAGE_UPLOAD_SIGNING_SECRET = "test-hmac-secret-12345";

  try {
    const adapter = new LocalStorageAdapter({
      rootDir,
      signingSecret: process.env.STORAGE_UPLOAD_SIGNING_SECRET,
    });

    const signed = await adapter.createSignedUploadUrl(
      "published-articles",
      "published-legacy/cjmr/direct-upload.pdf",
      { upsert: false, maxSizeBytes: 1024 },
    );

    assert.ok(signed.signedUrl.startsWith("/api/storage/upload?token="));
    const claims = verifyLocalUploadToken(
      signed.token,
      process.env.STORAGE_UPLOAD_SIGNING_SECRET,
    );
    assert.equal(claims.bucket, "published-articles");
    assert.equal(claims.objectPath, "published-legacy/cjmr/direct-upload.pdf");

    // 1. Valid PUT upload succeeds
    const payload = Buffer.from("%PDF-1.4\nhello world\n%%EOF\n", "latin1");
    const okRes = await localUploadPut(
      new Request(`http://localhost:3000${signed.signedUrl}`, {
        method: "PUT",
        headers: {
          "content-type": "application/pdf",
          "content-length": String(payload.length),
        },
        body: payload,
      }),
    );
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; sizeBytes: number };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.sizeBytes, payload.length);

    // 2. Duplicate PUT when upsert=false returns 409
    const dupRes = await localUploadPut(
      new Request(`http://localhost:3000${signed.signedUrl}`, {
        method: "PUT",
        headers: { "content-type": "application/pdf" },
        body: payload,
      }),
    );
    assert.equal(dupRes.status, 409);

    // 3. Tampered token returns 403
    const tamperedUrl = `${signed.signedUrl}tampered`;
    const tamperedRes = await localUploadPut(
      new Request(`http://localhost:3000${tamperedUrl}`, {
        method: "PUT",
        body: payload,
      }),
    );
    assert.equal(tamperedRes.status, 403);

    // 4. Expired token returns 401
    const expiredToken = signLocalUploadToken(
      {
        bucket: "published-articles",
        objectPath: "published-legacy/cjmr/expired.pdf",
        maxSizeBytes: 1024,
        upsert: false,
        exp: Date.now() - 10_000,
      },
      process.env.STORAGE_UPLOAD_SIGNING_SECRET,
    );
    const expiredRes = await localUploadPut(
      new Request(
        `http://localhost:3000/api/storage/upload?token=${encodeURIComponent(expiredToken)}`,
        { method: "PUT", body: payload },
      ),
    );
    assert.equal(expiredRes.status, 401);

    // 5. Oversized payload returns 413
    const smallToken = signLocalUploadToken(
      {
        bucket: "published-articles",
        objectPath: "published-legacy/cjmr/too-big.pdf",
        maxSizeBytes: 10,
        upsert: false,
      },
      process.env.STORAGE_UPLOAD_SIGNING_SECRET,
    );
    const oversizedRes = await localUploadPut(
      new Request(
        `http://localhost:3000/api/storage/upload?token=${encodeURIComponent(smallToken)}`,
        {
          method: "PUT",
          body: Buffer.alloc(64, 0x41),
        },
      ),
    );
    assert.equal(oversizedRes.status, 413);
  } finally {
    if (prevDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = prevDriver;
    if (prevRoot === undefined) delete process.env.LOCAL_STORAGE_ROOT;
    else process.env.LOCAL_STORAGE_ROOT = prevRoot;
    if (prevSecret === undefined)
      delete process.env.STORAGE_UPLOAD_SIGNING_SECRET;
    else process.env.STORAGE_UPLOAD_SIGNING_SECRET = prevSecret;
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("/api/media/[...path] serves published-articles with ETag, immutable caching, 304, 206 Range, and isolates academic-private", async () => {
  const rootDir = createTempDir("cas-media-route-");
  const prevDriver = process.env.STORAGE_DRIVER;
  const prevRoot = process.env.LOCAL_STORAGE_ROOT;

  process.env.STORAGE_DRIVER = "local";
  process.env.LOCAL_STORAGE_ROOT = rootDir;

  try {
    const adapter = new LocalStorageAdapter({ rootDir });
    const samplePdf = Buffer.from("%PDF-1.7\n0123456789\n%%EOF\n", "latin1");
    await adapter.upload(
      "published-articles",
      "published-covers/cjmr/vol3-cover.pdf",
      samplePdf,
    );
    await adapter.upload(
      "academic-private",
      "journal/j1/private-manuscript.pdf",
      samplePdf,
    );

    const segments = ["published-covers", "cjmr", "vol3-cover.pdf"];

    // HEAD returns 200 + immutable Cache-Control + ETag
    const headRes = await mediaHead(
      new Request(
        "http://localhost:3000/api/media/published-covers/cjmr/vol3-cover.pdf",
        { method: "HEAD" },
      ),
      { params: Promise.resolve({ path: segments }) },
    );
    assert.equal(headRes.status, 200);
    assert.equal(
      headRes.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(headRes.headers.get("accept-ranges"), "bytes");
    assert.equal(
      headRes.headers.get("content-length"),
      String(samplePdf.length),
    );
    const etag = headRes.headers.get("etag");
    assert.ok(etag);

    // Conditional If-None-Match returns 304
    const notModRes = await mediaGet(
      new Request(
        "http://localhost:3000/api/media/published-covers/cjmr/vol3-cover.pdf",
        { headers: { "if-none-match": etag } },
      ),
      { params: Promise.resolve({ path: segments }) },
    );
    assert.equal(notModRes.status, 304);

    // Range request returns HTTP 206 with exact %PDF- slice
    const rangeRes = await mediaGet(
      new Request(
        "http://localhost:3000/api/media/published-covers/cjmr/vol3-cover.pdf",
        { headers: { range: "bytes=0-4" } },
      ),
      { params: Promise.resolve({ path: segments }) },
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(
      rangeRes.headers.get("content-range"),
      `bytes 0-4/${samplePdf.length}`,
    );
    assert.equal(await rangeRes.text(), "%PDF-");

    // Private bucket object is NEVER exposed on /api/media
    const privateRes = await mediaGet(
      new Request(
        "http://localhost:3000/api/media/journal/j1/private-manuscript.pdf",
      ),
      {
        params: Promise.resolve({
          path: ["journal", "j1", "private-manuscript.pdf"],
        }),
      },
    );
    assert.equal(privateRes.status, 404);

    // Traversal attempt returns 400
    const badRes = await mediaGet(
      new Request("http://localhost:3000/api/media/../academic-private/x"),
      { params: Promise.resolve({ path: ["..", "academic-private", "x"] }) },
    );
    assert.equal(badRes.status, 400);
  } finally {
    if (prevDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = prevDriver;
    if (prevRoot === undefined) delete process.env.LOCAL_STORAGE_ROOT;
    else process.env.LOCAL_STORAGE_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("resolvePublicMediaUrl rewrites Supabase public URLs only under local driver and preserves backward compatibility", () => {
  const coverUrl =
    "https://exampleproj.supabase.co/storage/v1/object/public/published-articles/published-covers/cjmr/1795534006812_Volume_3_Issue_5_2026.jpg";
  const announcementUrl =
    "https://exampleproj.supabase.co/storage/v1/object/public/published-articles/announcements/1793710048423_Poster.png";

  // Under supabase (default), URLs remain unchanged
  assert.equal(
    resolvePublicMediaUrl(coverUrl, { driver: "supabase" }),
    coverUrl,
  );
  assert.equal(
    resolvePublicMediaUrl(announcementUrl, { driver: "supabase" }),
    announcementUrl,
  );

  // Under local, Supabase published-articles URLs rewrite to /api/media/...
  assert.equal(
    resolvePublicMediaUrl(coverUrl, { driver: "local" }),
    "/api/media/published-covers/cjmr/1795534006812_Volume_3_Issue_5_2026.jpg",
  );
  assert.equal(
    resolvePublicMediaUrl(announcementUrl, { driver: "local" }),
    "/api/media/announcements/1793710048423_Poster.png",
  );

  // Local / static / already-rewritten paths stay unchanged
  assert.equal(
    resolvePublicMediaUrl("/assets/images/scope-library.jpg", {
      driver: "local",
    }),
    "/assets/images/scope-library.jpg",
  );
  assert.equal(
    resolvePublicMediaUrl("/api/media/published-covers/cjmr/cover.jpg", {
      driver: "local",
    }),
    "/api/media/published-covers/cjmr/cover.jpg",
  );
  assert.equal(resolvePublicMediaUrl(null, { driver: "local" }), null);

  // Object path extraction works for both Supabase and /api/media URLs
  assert.equal(
    extractPublishedArticleObjectPath(coverUrl),
    "published-covers/cjmr/1795534006812_Volume_3_Issue_5_2026.jpg",
  );
  assert.equal(
    extractPublishedArticleObjectPath("/api/media/announcements/poster.png"),
    "announcements/poster.png",
  );
});

test("proxy skips Supabase session refresh on /api/media and public crawlable routes while keeping auth routes active", () => {
  const skippedPaths = [
    "/",
    "/articles/sample-article",
    "/articles/sample-article/sample-article.pdf",
    "/journals/cjmr",
    "/journals/existentia/about",
    "/cjmr",
    "/archives",
    "/current-issue",
    "/announcements",
    "/sitemap.xml",
    "/robots.txt",
    "/api/media/published-covers/cjmr/cover.jpg",
    "/api/articles/sample/pdf",
    "/api/issues/iss-1/toc",
    "/api/health",
    "/api/storage/upload",
  ];
  for (const p of skippedPaths) {
    assert.equal(
      shouldRefreshSupabaseSession(p),
      false,
      `Expected session refresh to be skipped for ${p}`,
    );
  }

  const authPaths = [
    "/admin",
    "/admin/articles",
    "/author/submissions",
    "/editor/cjmr",
    "/login",
    "/auth/callback",
    "/workspaces",
    "/account",
    "/notifications",
    "/submit",
    "/cjmr/submit",
    "/cjmr/editor",
    "/api/author/submissions/s1/files",
    "/api/requests/r1/attachments",
  ];
  for (const p of authPaths) {
    assert.equal(
      shouldRefreshSupabaseSession(p),
      true,
      `Expected session refresh to run for ${p}`,
    );
  }
});

test("next.config.ts enables standalone output, Googlebot htmlLimitedBots (<head> Scholar tags), and public page cache headers", async () => {
  assert.equal(nextConfig.output, "standalone");
  assert.ok(nextConfig.htmlLimitedBots instanceof RegExp);
  assert.equal(
    nextConfig.htmlLimitedBots.test(
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    ),
    true,
  );
  assert.equal(nextConfig.htmlLimitedBots.test("GoogleScholar/1.0"), true);

  assert.ok(typeof nextConfig.headers === "function");
  const headerRules = await nextConfig.headers();
  const articleRule = headerRules.find(
    (r) => r.source === "/articles/:articleSlug",
  );
  assert.ok(
    articleRule,
    "Expected Cache-Control header rule for /articles/:articleSlug",
  );
  const articleCc = articleRule.headers.find((h) => h.key === "Cache-Control");
  assert.ok(articleCc?.value.includes("public"));
  assert.ok(articleCc?.value.includes("s-maxage="));
  assert.ok(articleCc?.value.includes("stale-while-revalidate="));

  const journalRule = headerRules.find((r) => r.source === "/journals/:path*");
  assert.ok(
    journalRule,
    "Expected Cache-Control header rule for /journals/:path*",
  );

  // Confirm Range & If-Range utilities continue working cleanly for HTTP 206 PDF streaming
  assert.deepEqual(parseRangeHeader("bytes=0-1023", 5000), {
    start: 0,
    end: 1023,
  });
  assert.equal(parseRangeHeader("bytes=6000-7000", 5000), "unsatisfiable");
  assert.equal(evaluateIfRange('"slug-123"', '"slug-123"', 123000), true);
  assert.equal(evaluateIfRange('"slug-old"', '"slug-123"', 123000), false);
});
