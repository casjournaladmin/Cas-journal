import "dotenv/config";

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";

const BUCKETS = ["published-articles", "academic-private"] as const;
type BucketName = (typeof BUCKETS)[number];

const PAGE_LIMIT = 1000;
const DOWNLOAD_CONCURRENCY = 2;
const MAX_DOWNLOAD_ATTEMPTS = 5;

interface ListedStorageObject {
  bucket: BucketName;
  objectPath: string;
  id: string;
  mimeType: string | null;
  reportedSizeBytes: number | null;
  updatedAt: string | null;
}

interface StoredFileRecord {
  id: string;
  bucket: string;
  objectPath: string;
  mimeType: string;
  sizeBytes: string;
  isReferencedByRelation: boolean;
}

interface PdfValidationResult {
  checked: boolean;
  hasPdfHeader: boolean;
  hasEofFooter: boolean;
  valid: boolean;
}

interface ExportedObjectEntry {
  bucket: BucketName;
  objectPath: string;
  localRelativePath: string;
  mimeType: string | null;
  reportedSizeBytes: number | null;
  actualSizeBytes: number;
  sizeMatchesReported: boolean | null;
  sha256: string;
  pdfValidation: PdfValidationResult;
  inStoredFile: boolean;
  storedFileId: string | null;
  referencedByRelation: boolean;
  referencedByCoverOrAnnouncement: boolean;
  classification:
    | "indexed_referenced"
    | "indexed_unreferenced"
    | "unindexed_live_cover_or_announcement"
    | "orphaned_unindexed";
}

function getBackupRoot(): string {
  return path.join(os.homedir(), "casjournals-backups");
}

function sanitizePostgresConnectionString(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  for (const param of [
    "pgbouncer",
    "connection_limit",
    "pool_timeout",
    "schema",
    "sslmode",
  ]) {
    parsed.searchParams.delete(param);
  }
  parsed.port = "5432";
  return parsed.toString();
}

function validatePdfBuffer(
  buffer: Buffer,
  objectPath: string,
  mimeType: string | null,
): PdfValidationResult {
  const isPdf =
    objectPath.toLowerCase().endsWith(".pdf") ||
    mimeType?.toLowerCase() === "application/pdf";

  if (!isPdf) {
    return {
      checked: false,
      hasPdfHeader: false,
      hasEofFooter: false,
      valid: true,
    };
  }

  const headSlice = buffer.subarray(0, Math.min(buffer.length, 1024));
  const tailSlice = buffer.subarray(Math.max(0, buffer.length - 1024));
  const hasPdfHeader = headSlice.toString("latin1").includes("%PDF-");
  const hasEofFooter = tailSlice.toString("latin1").includes("%%EOF");

  return {
    checked: true,
    hasPdfHeader,
    hasEofFooter,
    valid: buffer.length > 0 && hasPdfHeader && hasEofFooter,
  };
}

function resolveSafeDestination(
  bucketRoot: string,
  objectPath: string,
): string {
  const normalizedSegments = objectPath.split("/").filter(Boolean);
  if (
    normalizedSegments.length === 0 ||
    normalizedSegments.some((seg) => seg === "." || seg === "..")
  ) {
    throw new Error(`Unsafe storage object path detected: ${objectPath}`);
  }
  const dest = path.resolve(bucketRoot, ...normalizedSegments);
  const resolvedRoot = path.resolve(bucketRoot);
  if (!dest.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Path traversal prevented for object: ${objectPath}`);
  }
  return dest;
}

async function listBucketObjectsRecursive(
  supabase: SupabaseClient,
  bucket: BucketName,
  prefix = "",
): Promise<ListedStorageObject[]> {
  const results: ListedStorageObject[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, {
      limit: PAGE_LIMIT,
      offset,
      sortBy: { column: "name", order: "asc" },
    });

    if (error) {
      throw new Error(
        `Failed listing bucket "${bucket}" at prefix "${prefix}" (offset=${offset}): ${error.message}`,
      );
    }

    if (!data || data.length === 0) {
      break;
    }

    for (const item of data) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) {
        const nested = await listBucketObjectsRecursive(
          supabase,
          bucket,
          fullPath,
        );
        results.push(...nested);
      } else {
        const meta = (item.metadata ?? null) as Record<string, unknown> | null;
        const sizeVal =
          meta && typeof meta.size === "number"
            ? meta.size
            : meta && typeof meta.size === "string"
              ? Number(meta.size)
              : null;
        const mimeVal =
          meta && typeof meta.mimetype === "string" ? meta.mimetype : null;

        results.push({
          bucket,
          objectPath: fullPath,
          id: item.id,
          mimeType: mimeVal,
          reportedSizeBytes:
            sizeVal !== null && Number.isFinite(sizeVal) ? sizeVal : null,
          updatedAt: item.updated_at ?? null,
        });
      }
    }

    if (data.length < PAGE_LIMIT) {
      break;
    }
    offset += data.length;
  }

  return results;
}

async function downloadWithRetry(
  supabase: SupabaseClient,
  bucket: BucketName,
  objectPath: string,
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const { data, error } = await supabase.storage
        .from(bucket)
        .download(objectPath);
      if (error || !data) {
        throw new Error(error?.message || "Empty download payload");
      }
      const arrayBuffer = await data.arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (err) {
      lastError = err;
      if (attempt < MAX_DOWNLOAD_ATTEMPTS) {
        const delayMs = 1000 * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw new Error(
    `Failed downloading "${bucket}/${objectPath}" after ${MAX_DOWNLOAD_ATTEMPTS} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

async function loadDatabaseReconciliationData(): Promise<{
  storedFiles: StoredFileRecord[];
  referencedPublicPaths: Set<string>;
}> {
  const rawDbUrl = process.env.DATABASE_URL?.trim();
  if (!rawDbUrl) {
    throw new Error("DATABASE_URL environment variable is required.");
  }

  const client = new pg.Client({
    connectionString: sanitizePostgresConnectionString(rawDbUrl),
    ssl: { rejectUnauthorized: false },
  });

  await client.connect();
  try {
    const sfRes = await client.query<{
      id: string;
      bucket: string;
      objectPath: string;
      mimeType: string;
      sizeBytes: string;
      isReferencedByRelation: boolean;
    }>(`
      SELECT
        sf.id,
        sf.bucket,
        sf."objectPath",
        sf."mimeType",
        sf."sizeBytes"::text AS "sizeBytes",
        (
          af.id IS NOT NULL
          OR smf.id IS NOT NULL
          OR sv1.id IS NOT NULL
          OR sv2.id IS NOT NULL
          OR ca.id IS NOT NULL
          OR ra.id IS NOT NULL
          OR ica.id IS NOT NULL
        ) AS "isReferencedByRelation"
      FROM public."StoredFile" sf
      LEFT JOIN public."ArticleFile" af ON af."storedFileId" = sf.id
      LEFT JOIN public."SubmissionFile" smf ON smf."storedFileId" = sf.id
      LEFT JOIN public."SubmissionVersion" sv1 ON sv1."manuscriptStoredFileId" = sf.id
      LEFT JOIN public."SubmissionVersion" sv2 ON sv2."responseStoredFileId" = sf.id
      LEFT JOIN public."ConversationAttachment" ca ON ca."storedFileId" = sf.id
      LEFT JOIN public."ReviewAttachment" ra ON ra."storedFileId" = sf.id
      LEFT JOIN public."InternalChatAttachment" ica ON ica."storedFileId" = sf.id
      ORDER BY sf.bucket, sf."objectPath"
    `);

    const urlRes = await client.query<{ object_path: string }>(`
      SELECT DISTINCT object_path FROM (
        SELECT substring("coverImageUrl" FROM '/storage/v1/object/public/published-articles/(.+)$') AS object_path
        FROM public."Article"
        WHERE "coverImageUrl" IS NOT NULL AND "coverImageUrl" <> ''
        UNION
        SELECT substring("imageUrl" FROM '/storage/v1/object/public/published-articles/(.+)$') AS object_path
        FROM public."Announcement"
        WHERE "imageUrl" IS NOT NULL AND "imageUrl" <> ''
      ) t
      WHERE object_path IS NOT NULL
    `);

    const referencedPublicPaths = new Set<string>(
      urlRes.rows.map((r) => r.object_path),
    );

    return {
      storedFiles: sfRes.rows,
      referencedPublicPaths,
    };
  } finally {
    await client.end();
  }
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function consume() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => consume(),
  );
  await Promise.all(runners);
  return results;
}

async function main() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!supabaseUrl || !secretKey) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are required.",
    );
  }

  const backupRoot = getBackupRoot();
  const storageRoot = path.join(backupRoot, "storage");
  const manifestsRoot = path.join(backupRoot, "manifests");

  mkdirSync(storageRoot, { recursive: true, mode: 0o700 });
  mkdirSync(manifestsRoot, { recursive: true, mode: 0o700 });
  chmodSync(backupRoot, 0o700);
  chmodSync(storageRoot, 0o700);
  chmodSync(manifestsRoot, 0o700);

  const supabase = createClient(supabaseUrl, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    realtime: {
      transport: (typeof WebSocket !== "undefined"
        ? WebSocket
        : class {}) as unknown as typeof WebSocket,
    },
  });

  console.log("Loading database StoredFile & URL reconciliation records...");
  const { storedFiles, referencedPublicPaths } =
    await loadDatabaseReconciliationData();

  const storedFileMap = new Map<string, StoredFileRecord>();
  for (const sf of storedFiles) {
    storedFileMap.set(`${sf.bucket}/${sf.objectPath}`, sf);
  }

  const allListed: ListedStorageObject[] = [];
  for (const bucket of BUCKETS) {
    console.log(`Recursively listing bucket: ${bucket}...`);
    const listed = await listBucketObjectsRecursive(supabase, bucket);
    console.log(`  Found ${listed.length} objects in ${bucket}`);
    allListed.push(...listed);
  }

  console.log(
    `Exporting ${allListed.length} total objects with exclusive 'wx' writes...`,
  );

  let completed = 0;
  const exportedEntries = await runPool(
    allListed,
    DOWNLOAD_CONCURRENCY,
    async (obj): Promise<ExportedObjectEntry> => {
      const bucketRoot = path.join(storageRoot, obj.bucket);
      const destPath = resolveSafeDestination(bucketRoot, obj.objectPath);
      mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

      const buffer = await downloadWithRetry(
        supabase,
        obj.bucket,
        obj.objectPath,
      );

      // Exclusive 'wx' write ensures no silent overwrites
      writeFileSync(destPath, buffer, { flag: "wx", mode: 0o600 });

      const sha256 = createHash("sha256").update(buffer).digest("hex");
      const pdfValidation = validatePdfBuffer(
        buffer,
        obj.objectPath,
        obj.mimeType,
      );

      const key = `${obj.bucket}/${obj.objectPath}`;
      const sfMatch = storedFileMap.get(key) ?? null;
      const isLiveCoverOrAnnouncement =
        obj.bucket === "published-articles" &&
        referencedPublicPaths.has(obj.objectPath);

      let classification: ExportedObjectEntry["classification"];
      if (sfMatch) {
        classification = sfMatch.isReferencedByRelation
          ? "indexed_referenced"
          : "indexed_unreferenced";
      } else if (isLiveCoverOrAnnouncement) {
        classification = "unindexed_live_cover_or_announcement";
      } else {
        classification = "orphaned_unindexed";
      }

      completed++;
      if (completed % 50 === 0 || completed === allListed.length) {
        console.log(`  Exported ${completed}/${allListed.length} objects...`);
      }

      return {
        bucket: obj.bucket,
        objectPath: obj.objectPath,
        localRelativePath: path.relative(backupRoot, destPath),
        mimeType: obj.mimeType,
        reportedSizeBytes: obj.reportedSizeBytes,
        actualSizeBytes: buffer.length,
        sizeMatchesReported:
          obj.reportedSizeBytes !== null
            ? buffer.length === obj.reportedSizeBytes
            : null,
        sha256,
        pdfValidation,
        inStoredFile: sfMatch !== null,
        storedFileId: sfMatch?.id ?? null,
        referencedByRelation: sfMatch?.isReferencedByRelation ?? false,
        referencedByCoverOrAnnouncement: isLiveCoverOrAnnouncement,
        classification,
      };
    },
  );

  const exportedKeySet = new Set(
    exportedEntries.map((e) => `${e.bucket}/${e.objectPath}`),
  );

  const storedFilesMissingFromStorage = storedFiles
    .filter((sf) => !exportedKeySet.has(`${sf.bucket}/${sf.objectPath}`))
    .map((sf) => ({
      id: sf.id,
      bucket: sf.bucket,
      objectPath: sf.objectPath,
      mimeType: sf.mimeType,
      sizeBytes: Number(sf.sizeBytes),
      isReferencedByRelation: sf.isReferencedByRelation,
    }));

  const zeroByteFiles = exportedEntries.filter((e) => e.actualSizeBytes === 0);
  const pdfEntries = exportedEntries.filter((e) => e.pdfValidation.checked);
  const invalidPdfEntries = pdfEntries.filter((e) => !e.pdfValidation.valid);

  const byBucket: Record<
    BucketName,
    { objectCount: number; totalBytes: number; totalMB: number }
  > = {
    "published-articles": { objectCount: 0, totalBytes: 0, totalMB: 0 },
    "academic-private": { objectCount: 0, totalBytes: 0, totalMB: 0 },
  };

  for (const entry of exportedEntries) {
    byBucket[entry.bucket].objectCount++;
    byBucket[entry.bucket].totalBytes += entry.actualSizeBytes;
  }
  for (const bucket of BUCKETS) {
    byBucket[bucket].totalMB = Number(
      (byBucket[bucket].totalBytes / (1024 * 1024)).toFixed(2),
    );
  }

  const totalBytes = exportedEntries.reduce(
    (sum, e) => sum + e.actualSizeBytes,
    0,
  );

  const classificationCounts = {
    indexed_referenced: exportedEntries.filter(
      (e) => e.classification === "indexed_referenced",
    ).length,
    indexed_unreferenced: exportedEntries.filter(
      (e) => e.classification === "indexed_unreferenced",
    ).length,
    unindexed_live_cover_or_announcement: exportedEntries.filter(
      (e) => e.classification === "unindexed_live_cover_or_announcement",
    ).length,
    orphaned_unindexed: exportedEntries.filter(
      (e) => e.classification === "orphaned_unindexed",
    ).length,
  };

  const manifest = {
    generatedAt: new Date().toISOString(),
    summary: {
      totalExportedObjects: exportedEntries.length,
      totalBytes,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      byBucket,
      zeroByteFileCount: zeroByteFiles.length,
      pdfCheckedCount: pdfEntries.length,
      pdfValidCount: pdfEntries.length - invalidPdfEntries.length,
      pdfInvalidCount: invalidPdfEntries.length,
      storedFileTotalRows: storedFiles.length,
      storedFilesMatchedInStorage:
        storedFiles.length - storedFilesMissingFromStorage.length,
      storedFilesMissingFromStorageCount: storedFilesMissingFromStorage.length,
      storedFilesMissingFromStorageLiveReferencedCount:
        storedFilesMissingFromStorage.filter((r) => r.isReferencedByRelation)
          .length,
      storageObjectsNotInStoredFileCount: exportedEntries.filter(
        (e) => !e.inStoredFile,
      ).length,
      classificationCounts,
    },
    storedFilesMissingFromStorage,
    invalidPdfs: invalidPdfEntries.map((e) => ({
      bucket: e.bucket,
      objectPath: e.objectPath,
      actualSizeBytes: e.actualSizeBytes,
      pdfValidation: e.pdfValidation,
    })),
    objects: exportedEntries,
  };

  const manifestPath = path.join(manifestsRoot, "storage_manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), {
    flag: "wx",
    mode: 0o600,
  });

  console.log("\n=== STORAGE EXPORT SUMMARY ===");
  console.log(JSON.stringify(manifest.summary, null, 2));
  console.log(`Manifest written to: ${manifestPath}`);
}

main().catch((err) => {
  console.error(
    "Storage export failed:",
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
