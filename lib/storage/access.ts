import "server-only";

import { NextResponse } from "next/server";

import {
  requireJournalRole,
  requireSubmissionFileAccess,
  requireSubmissionOwner,
} from "@/lib/auth/authorization";
import { prisma } from "@/lib/db/prisma";
import { getStorageAdapter, getStorageDriver } from "@/lib/storage/adapter";
import {
  createArticleObjectPath,
  createSubmissionObjectPath,
  storageBuckets,
} from "@/lib/storage/paths";

const EDITABLE_SUBMISSION_STATUSES = new Set([
  "DRAFT",
  "CORRECTION_REQUESTED",
  "REVISION_REQUESTED",
]);

/**
 * Serves a private file after caller has verified authentication & authorization.
 * - Under STORAGE_DRIVER="supabase": redirects to a short-lived signed URL.
 * - Under STORAGE_DRIVER="local": streams the file directly from LocalStorageAdapter
 *   with strict private, no-store cache headers.
 */
export async function serveAuthorizedPrivateFile(input: {
  bucket: string;
  objectPath: string;
  expiresInSeconds?: number;
  originalFileName?: string;
  mimeType?: string;
}): Promise<Response> {
  const storage = getStorageAdapter();

  if (getStorageDriver() === "local") {
    const downloaded = await storage.download(input.bucket, input.objectPath);
    if (!downloaded) {
      return NextResponse.json({ error: "File unavailable." }, { status: 404 });
    }
    const safeName = (
      input.originalFileName ||
      input.objectPath.split("/").pop() ||
      "file"
    ).replace(/[^a-zA-Z0-9._-]/g, "_");
    const contentType = input.mimeType || downloaded.contentType;
    const isInline =
      contentType === "application/pdf" || contentType.startsWith("image/");

    return new Response(downloaded.stream, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": `${isInline ? "inline" : "attachment"}; filename="${safeName}"`,
        "Content-Length": String(downloaded.sizeBytes),
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const signedUrl = await storage.createSignedUrl(
    input.bucket,
    input.objectPath,
    input.expiresInSeconds ?? 60,
  );
  if (!signedUrl) {
    return NextResponse.json({ error: "File unavailable." }, { status: 404 });
  }
  return NextResponse.redirect(signedUrl);
}

export async function getAuthorizedSubmissionFile(
  submissionFileId: string,
  expectedSubmissionId?: string,
) {
  const submissionFile = await prisma.submissionFile.findUnique({
    where: { id: submissionFileId },
    select: {
      submissionId: true,
      type: true,
      storedFile: {
        select: {
          bucket: true,
          objectPath: true,
          originalFileName: true,
          mimeType: true,
        },
      },
    },
  });

  if (!submissionFile) throw new Error("Submission file not found.");
  if (
    expectedSubmissionId &&
    submissionFile.submissionId !== expectedSubmissionId
  ) {
    throw new Error("Submission file not found.");
  }

  await requireSubmissionFileAccess(
    submissionFile.submissionId,
    submissionFile.type,
  );

  return submissionFile.storedFile;
}

export async function createSubmissionFileDownloadUrl(
  submissionFileId: string,
  expectedSubmissionId?: string,
) {
  const storedFile = await getAuthorizedSubmissionFile(
    submissionFileId,
    expectedSubmissionId,
  );

  const storage = getStorageAdapter();
  const signedUrl = await storage.createSignedUrl(
    storedFile.bucket,
    storedFile.objectPath,
    60,
  );

  if (!signedUrl) {
    throw new Error("Failed to create signed download URL.");
  }

  return signedUrl;
}

export async function createSubmissionUploadUrl(input: {
  submissionId: string;
  originalFileName: string;
}) {
  const { user, submission } = await requireSubmissionOwner(input.submissionId);
  if (!user.isActive) {
    throw new Error("Inactive users cannot upload submission files.");
  }
  const fullSubmission = await prisma.submission.findFirst({
    where: {
      id: submission.id,
      ownerId: user.id,
    },
    select: { status: true },
  });
  if (
    !fullSubmission ||
    !EDITABLE_SUBMISSION_STATUSES.has(fullSubmission.status)
  ) {
    throw new Error("This submission is not accepting uploads.");
  }

  const objectPath = createSubmissionObjectPath({
    journalId: submission.journalId,
    submissionId: submission.id,
    originalFileName: input.originalFileName,
  });
  const storage = getStorageAdapter();
  const data = await storage.createSignedUploadUrl(
    storageBuckets.privateAcademicFiles,
    objectPath,
    { upsert: false, maxSizeBytes: 35 * 1024 * 1024 },
  );

  return { ...data, bucket: storageBuckets.privateAcademicFiles, objectPath };
}

export async function createPublishedArticleUploadUrl(input: {
  articleId: string;
  originalFileName: string;
}) {
  const article = await prisma.article.findUnique({
    where: { id: input.articleId },
    select: {
      id: true,
      issue: { select: { volume: { select: { journalId: true } } } },
    },
  });

  if (!article) throw new Error("Article not found.");

  const journalId = article.issue.volume.journalId;
  await requireJournalRole(journalId, "JOURNAL_ADMIN");

  const objectPath = createArticleObjectPath({
    journalId,
    articleId: article.id,
    originalFileName: input.originalFileName,
  });
  const storage = getStorageAdapter();
  const data = await storage.createSignedUploadUrl(
    storageBuckets.publishedArticleFiles,
    objectPath,
    { upsert: false, maxSizeBytes: 35 * 1024 * 1024 },
  );

  return { ...data, bucket: storageBuckets.publishedArticleFiles, objectPath };
}
