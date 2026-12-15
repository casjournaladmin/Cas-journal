"use server";

import { revalidatePath } from "next/cache";

import { requireApplicationArea } from "@/lib/auth/authorization";
import { hasJournalRole, isSuperAdmin } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { invalidateArticlePublicCaches } from "@/lib/editorial/cache-invalidation";
import {
  deleteArticle,
  publishArticle as setArticlePublishedStatus,
  publishDirectLegacyArticle,
  updateDirectLegacyArticle,
  unpublishArticle,
} from "@/lib/editorial/legacy-mutations";
import {
  closeIssue,
  reopenIssue,
  publishIssueTOC,
} from "@/lib/editorial/issue-mutations";
import { getStorageAdapter } from "@/lib/storage/adapter";
import { parsePageRange } from "@/lib/metadata/scholar";
import {
  requestPublishingUploadUrl,
  verifyUploadedPublishingObject,
  type PublishingUploadCategory,
} from "@/lib/storage/publishing-upload";

export type AdminArticleFormState = {
  error?: string;
  success?: string;
  redirectTo?: string;
};

function manageableJournalIds(
  user: Awaited<ReturnType<typeof requireApplicationArea>>,
) {
  if (isSuperAdmin(user)) return null;
  return user.journalRoles
    .filter(
      ({ role, journal }) =>
        role === "JOURNAL_ADMIN" &&
        journal.isActive &&
        (!journal.department || journal.department.isActive),
    )
    .map(({ journalId }) => journalId);
}

function assertChanged(result: { count: number }) {
  if (result.count !== 1) throw new Error("Article unavailable.");
}

export async function requestLegacyPublishingUploadUrlAction(input: {
  journalSlug: string;
  originalFileName: string;
  sizeBytes: number;
  mimeType?: string;
  category: PublishingUploadCategory;
}) {
  try {
    const data = await requestPublishingUploadUrl(input);
    return { success: true, data };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to authorize upload.",
    };
  }
}

export async function createDirectLegacyArticleAction(
  _prevState: AdminArticleFormState,
  formData: FormData,
): Promise<AdminArticleFormState> {
  const user = await requireApplicationArea("admin");

  const title = (formData.get("title") as string)?.trim();
  const journalSlug = (formData.get("journalSlug") as string)?.trim();
  const volumeStr = formData.get("volume") as string;
  const issueStr = formData.get("issue") as string;
  const yearStr = formData.get("year") as string;
  const issueOrderStr = (formData.get("issueOrder") as string)?.trim();
  const publishedAtStr = (formData.get("publishedAt") as string)?.trim();
  const rawPageStart = (formData.get("pageStart") as string)?.trim() || null;
  const rawPageEnd = (formData.get("pageEnd") as string)?.trim() || null;
  const { firstPage: normStart, lastPage: normEnd } = parsePageRange(
    rawPageStart,
    rawPageEnd,
  );
  const pageStart = normStart || null;
  const pageEnd = normEnd || null;
  const abstract = (formData.get("abstract") as string)?.trim() || null;
  const keywordsStr = (formData.get("keywords") as string)?.trim();
  const doi = (formData.get("doi") as string)?.trim() || null;
  const authorNamesStr = (formData.get("authorNames") as string)?.trim();

  // Direct storage upload metadata
  const manuscriptObjectPath = (
    formData.get("manuscriptObjectPath") as string
  )?.trim();
  const manuscriptOriginalFileName = (
    formData.get("manuscriptOriginalFileName") as string
  )?.trim();

  const coverImageObjectPath = (
    formData.get("coverImageObjectPath") as string
  )?.trim();

  // Fallback files for backwards compatibility
  const manuscriptPdf = formData.get("manuscriptPdf") as File | null;
  const coverImageFile = formData.get("coverImage") as File | null;

  let publishedAt: Date | undefined = undefined;
  if (publishedAtStr) {
    const parsedDate = new Date(publishedAtStr);
    if (!Number.isNaN(parsedDate.getTime())) {
      publishedAt = parsedDate;
    }
  }

  let issueOrder: number | undefined = undefined;
  if (issueOrderStr) {
    const parsedOrder = Number.parseInt(issueOrderStr, 10);
    if (!Number.isNaN(parsedOrder) && parsedOrder > 0) {
      issueOrder = parsedOrder;
    }
  }

  if (!title || !journalSlug || !volumeStr || !issueStr) {
    return {
      error:
        "Please fill in manuscript title, journal, volume, and issue numbers.",
    };
  }

  const targetJournal = await prisma.journal.findUnique({
    where: { slug: journalSlug },
    select: { id: true },
  });

  if (!targetJournal) {
    return { error: "Target journal not found." };
  }

  if (
    !isSuperAdmin(user) &&
    !hasJournalRole(user, targetJournal.id, "JOURNAL_ADMIN")
  ) {
    return {
      error: "You are not authorized to publish content in this journal.",
    };
  }

  if (doi) {
    const existingDoi = await prisma.article.findUnique({
      where: { doi },
      select: { id: true, title: true },
    });
    if (existingDoi) {
      return {
        error: `DOI "${doi}" is already assigned to another published article.`,
      };
    }
  }

  if (!manuscriptObjectPath && (!manuscriptPdf || manuscriptPdf.size === 0)) {
    return { error: "Please select and upload a manuscript PDF file." };
  }

  const volume = Number.parseInt(volumeStr, 10);
  const issue = Number.parseInt(issueStr, 10);
  const year = yearStr
    ? Number.parseInt(yearStr, 10)
    : new Date().getFullYear();

  if (Number.isNaN(volume) || Number.isNaN(issue)) {
    return { error: "Volume and Issue numbers must be valid integers." };
  }

  const keywords = keywordsStr
    ? keywordsStr
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : [];

  let authors: Array<{
    fullName: string;
    affiliation?: string | null;
    email?: string | null;
    orcid?: string | null;
  }> = [];

  const authorsJson = formData.get("authorsJson") as string | null;
  if (authorsJson) {
    try {
      const parsed = JSON.parse(authorsJson);
      if (Array.isArray(parsed)) {
        authors = parsed
          .map(
            (a: {
              fullName?: string;
              affiliation?: string;
              email?: string;
              orcid?: string;
            }) => ({
              fullName: (a.fullName || "").trim(),
              affiliation: (a.affiliation || "").trim() || null,
              email: (a.email || "").trim() || null,
              orcid: (a.orcid || "").trim() || null,
            }),
          )
          .filter((a) => a.fullName.length > 0);
      }
    } catch {
      // fallback
    }
  }

  if (authors.length === 0) {
    authors = authorNamesStr
      ? authorNamesStr
          .split(",")
          .map((name) => ({ fullName: name.trim() }))
          .filter((a) => a.fullName.length > 0)
      : [{ fullName: user.displayName }];
  }

  const storage = getStorageAdapter();

  let pdfPath = "";
  let pdfName = "";
  let pdfSize = 0;
  let pdfMime = "application/pdf";
  let coverImagePath = "";
  let coverImageUrl: string | null = null;

  try {
    if (manuscriptObjectPath) {
      // 1. Direct-to-storage path: verify object in storage
      const verified = await verifyUploadedPublishingObject({
        bucket: "published-articles",
        objectPath: manuscriptObjectPath,
        expectedJournalSlug: journalSlug,
        category: "manuscript",
      });
      pdfPath = manuscriptObjectPath;
      pdfSize = verified.sizeBytes;
      pdfName =
        manuscriptOriginalFileName ||
        manuscriptObjectPath.split("/").pop() ||
        "manuscript.pdf";
      pdfMime = verified.mimeType;

      if (coverImageObjectPath) {
        await verifyUploadedPublishingObject({
          bucket: "published-articles",
          objectPath: coverImageObjectPath,
          expectedJournalSlug: journalSlug,
          category: "cover",
        });
        coverImagePath = coverImageObjectPath;
        coverImageUrl = storage.getPublicUrl(
          "published-articles",
          coverImageObjectPath,
        );
      }
    } else if (manuscriptPdf && manuscriptPdf.size > 0) {
      // 2. Fallback for backwards compatibility with multipart File uploads
      const pdfArrayBuffer = await manuscriptPdf.arrayBuffer();
      const pdfBuffer = Buffer.from(pdfArrayBuffer);
      const pdfFileName = manuscriptPdf.name.replace(/[^a-zA-Z0-9.-]/g, "_");
      pdfPath = `published-legacy/${journalSlug}/${Date.now()}_${pdfFileName}`;
      pdfName = manuscriptPdf.name;
      pdfSize = manuscriptPdf.size;
      pdfMime = manuscriptPdf.type || "application/pdf";

      try {
        await storage.upload("published-articles", pdfPath, pdfBuffer, {
          contentType: pdfMime,
          upsert: true,
          duplex: "half",
        });
      } catch (pdfUploadError) {
        return {
          error: `Failed to upload manuscript PDF: ${pdfUploadError instanceof Error ? pdfUploadError.message : String(pdfUploadError)}`,
        };
      }

      // Upload Cover Image if provided
      if (coverImageFile && coverImageFile.size > 0) {
        const imgArrayBuffer = await coverImageFile.arrayBuffer();
        const imgBuffer = Buffer.from(imgArrayBuffer);
        const imgFileName = coverImageFile.name.replace(/[^a-zA-Z0-9.-]/g, "_");
        const imgPath = `published-covers/${journalSlug}/${Date.now()}_${imgFileName}`;

        try {
          await storage.upload("published-articles", imgPath, imgBuffer, {
            contentType: coverImageFile.type || "image/jpeg",
            upsert: true,
            duplex: "half",
          });
          coverImagePath = imgPath;
          coverImageUrl = storage.getPublicUrl("published-articles", imgPath);
        } catch {
          // Non-fatal cover image upload failure
        }
      }
    }
  } catch (err: unknown) {
    return {
      error: `Storage upload error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let createdArticleSlug: string | null = null;
  let createdIssueId: string | undefined;
  try {
    const createdArticle = await publishDirectLegacyArticle({
      adminId: user.id,
      journalSlug,
      title,
      abstract,
      keywords,
      volume,
      issue,
      year,
      pageStart,
      pageEnd,
      doi,
      coverImageUrl,
      publishedAt,
      issueOrder,
      manuscriptFile: {
        bucket: "published-articles",
        objectPath: pdfPath,
        originalFileName: pdfName || "manuscript.pdf",
        sizeBytes: pdfSize,
        mimeType: pdfMime,
      },
      authors,
    });
    createdArticleSlug = createdArticle.slug;
    createdIssueId = createdArticle.issueId;
  } catch (err: unknown) {
    let message = "Failed to publish legacy manuscript. Please try again.";
    let isRecoverableConflict = false;

    if (err instanceof Error) {
      if (
        err.message.includes("is already used in this volume/issue") ||
        err.message.includes("already assigned to another article")
      ) {
        isRecoverableConflict = true;
        message = err.message;
      } else if (
        err.message.includes("Unique constraint failed") ||
        err.message.includes("invocation")
      ) {
        isRecoverableConflict = true;
        message =
          "A unique record conflict was encountered. Please check the volume, issue, or DOI.";
      } else if (
        !err.message.includes("\n") &&
        !err.message.includes("PrismaClient") &&
        !err.message.includes("/")
      ) {
        message = err.message;
      }
    }

    // Only purge uploaded binary objects if failure is unrecoverable.
    // For recoverable form validation conflicts (order/DOI), preserve the file
    // so the admin can adjust the form input and retry without re-uploading.
    if (!isRecoverableConflict) {
      const uploadedPaths = [pdfPath, coverImagePath].filter(Boolean);
      if (uploadedPaths.length > 0) {
        try {
          await storage.remove("published-articles", uploadedPaths);
        } catch (cleanupErr) {
          console.error(
            "Legacy upload cleanup failed:",
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr),
          );
        }
      }
    }

    return { error: message };
  }

  if (createdArticleSlug) {
    invalidateArticlePublicCaches({
      slug: createdArticleSlug,
      journalSlug,
      issueId: createdIssueId,
    });
  } else {
    revalidatePath("/admin/articles");
    revalidatePath("/");
    revalidatePath("/current-issue");
    revalidatePath("/archives");
    revalidatePath("/sitemap.xml");
  }

  return { redirectTo: "/admin/articles?success=published" };
}

export async function toggleArticlePublicationAction(
  articleId: string,
  currentlyPublished: boolean,
) {
  const user = await requireApplicationArea("admin");
  const journalIds = manageableJournalIds(user);
  const article = await prisma.article.findUnique({
    where: { id: articleId },
    select: {
      slug: true,
      issueId: true,
      issue: {
        select: { volume: { select: { journal: { select: { slug: true } } } } },
      },
    },
  });

  if (currentlyPublished) {
    assertChanged(await unpublishArticle(articleId, journalIds));
  } else {
    assertChanged(await setArticlePublishedStatus(articleId, journalIds));
  }

  if (article) {
    invalidateArticlePublicCaches({
      slug: article.slug,
      journalSlug: article.issue?.volume?.journal?.slug,
      issueId: article.issueId,
    });
  } else {
    revalidatePath("/admin/articles");
    revalidatePath("/");
    revalidatePath("/current-issue");
    revalidatePath("/archives");
    revalidatePath("/sitemap.xml");
  }
}

export async function deleteArticleAction(articleId: string) {
  const user = await requireApplicationArea("admin");
  const article = await prisma.article.findUnique({
    where: { id: articleId },
    select: {
      slug: true,
      issueId: true,
      issue: {
        select: { volume: { select: { journal: { select: { slug: true } } } } },
      },
    },
  });

  await deleteArticle(articleId, manageableJournalIds(user));

  if (article) {
    invalidateArticlePublicCaches({
      slug: article.slug,
      journalSlug: article.issue?.volume?.journal?.slug,
      issueId: article.issueId,
    });
  } else {
    revalidatePath("/admin/articles");
    revalidatePath("/");
    revalidatePath("/current-issue");
    revalidatePath("/archives");
    revalidatePath("/sitemap.xml");
  }
}

export async function closeIssueAdminAction(issueId: string) {
  const user = await requireApplicationArea("admin");
  await closeIssue({
    adminId: user.id,
    issueId,
  });
  revalidatePath("/admin/articles");
  revalidatePath("/");
  revalidatePath("/current-issue");
  revalidatePath("/archives");
}

export async function reopenIssueAdminAction(issueId: string) {
  const user = await requireApplicationArea("admin");
  await reopenIssue({
    adminId: user.id,
    issueId,
  });
  revalidatePath("/admin/articles");
  revalidatePath("/");
  revalidatePath("/current-issue");
  revalidatePath("/archives");
}

export async function publishIssueTOCAdminAction(issueId: string) {
  const user = await requireApplicationArea("admin");
  await publishIssueTOC({
    adminId: user.id,
    issueId,
  });
  revalidatePath("/admin/articles");
  revalidatePath("/");
  revalidatePath("/current-issue");
  revalidatePath("/archives");
}

export async function updateArticleAction(
  _prevState: AdminArticleFormState,
  formData: FormData,
): Promise<AdminArticleFormState> {
  const user = await requireApplicationArea("admin");
  const articleId = (formData.get("articleId") as string)?.trim();
  const title = (formData.get("title") as string)?.trim();
  const volumeStr = formData.get("volume") as string;
  const issueStr = formData.get("issue") as string;
  const yearStr = formData.get("year") as string;
  const issueOrderStr = (formData.get("issueOrder") as string)?.trim();
  const publishedAtStr = (formData.get("publishedAt") as string)?.trim();
  const rawPageStart = (formData.get("pageStart") as string)?.trim() || null;
  const rawPageEnd = (formData.get("pageEnd") as string)?.trim() || null;
  const { firstPage: normStart, lastPage: normEnd } = parsePageRange(
    rawPageStart,
    rawPageEnd,
  );
  const pageStart = normStart || null;
  const pageEnd = normEnd || null;
  const abstract = (formData.get("abstract") as string)?.trim() || null;
  const keywordsStr = (formData.get("keywords") as string)?.trim();
  const doi = (formData.get("doi") as string)?.trim() || null;

  const manuscriptPdf = formData.get("manuscriptPdf") as File | null;
  const coverImageFile = formData.get("coverImage") as File | null;

  const manuscriptObjectPath = (
    formData.get("manuscriptObjectPath") as string
  )?.trim();
  const manuscriptOriginalFileName = (
    formData.get("manuscriptOriginalFileName") as string
  )?.trim();
  const coverImageObjectPath = (
    formData.get("coverImageObjectPath") as string
  )?.trim();

  if (!articleId) {
    return { error: "Article ID is missing." };
  }

  if (!title || !volumeStr || !issueStr) {
    return {
      error: "Please fill in manuscript title, volume, and issue numbers.",
    };
  }

  const existingArticle = await prisma.article.findUnique({
    where: { id: articleId },
    include: {
      issue: {
        include: {
          volume: {
            include: {
              journal: true,
            },
          },
        },
      },
    },
  });

  if (!existingArticle) {
    return { error: "Target article not found." };
  }

  const journal = existingArticle.issue.volume.journal;

  if (
    !isSuperAdmin(user) &&
    !hasJournalRole(user, journal.id, "JOURNAL_ADMIN")
  ) {
    return {
      error: "You are not authorized to edit content in this journal.",
    };
  }

  if (doi) {
    const duplicateDoi = await prisma.article.findFirst({
      where: {
        doi,
        id: { not: articleId },
      },
      select: { id: true, title: true },
    });
    if (duplicateDoi) {
      return {
        error: `DOI "${doi}" is already assigned to another published article.`,
      };
    }
  }

  const volume = Number.parseInt(volumeStr, 10);
  const issue = Number.parseInt(issueStr, 10);
  const year = yearStr
    ? Number.parseInt(yearStr, 10)
    : existingArticle.issue.volume.year;

  if (Number.isNaN(volume) || Number.isNaN(issue)) {
    return { error: "Volume and Issue numbers must be valid integers." };
  }

  let publishedAt: Date | undefined = undefined;
  if (publishedAtStr) {
    const parsedDate = new Date(publishedAtStr);
    if (!Number.isNaN(parsedDate.getTime())) {
      publishedAt = parsedDate;
    }
  }

  let issueOrder: number | undefined = undefined;
  if (issueOrderStr) {
    const parsedOrder = Number.parseInt(issueOrderStr, 10);
    if (!Number.isNaN(parsedOrder) && parsedOrder > 0) {
      issueOrder = parsedOrder;
    }
  }

  const keywords = keywordsStr
    ? keywordsStr
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : [];

  let authors: Array<{
    fullName: string;
    affiliation?: string | null;
    email?: string | null;
    orcid?: string | null;
  }> = [];

  const authorsJson = formData.get("authorsJson") as string | null;
  if (authorsJson) {
    try {
      const parsed = JSON.parse(authorsJson);
      if (Array.isArray(parsed)) {
        authors = parsed
          .map(
            (a: {
              fullName?: string;
              affiliation?: string;
              email?: string;
              orcid?: string;
            }) => ({
              fullName: (a.fullName || "").trim(),
              affiliation: (a.affiliation || "").trim() || null,
              email: (a.email || "").trim() || null,
              orcid: (a.orcid || "").trim() || null,
            }),
          )
          .filter((a) => a.fullName.length > 0);
      }
    } catch {
      // fallback
    }
  }

  if (authors.length === 0) {
    const authorNamesStr = (formData.get("authorNames") as string)?.trim();
    if (authorNamesStr) {
      authors = authorNamesStr
        .split(",")
        .map((name) => ({ fullName: name.trim() }))
        .filter((a) => a.fullName.length > 0);
    }
  }

  if (authors.length === 0) {
    return { error: "At least one author name is required." };
  }

  const storage = getStorageAdapter();
  let pdfPath = "";
  let pdfName = "";
  let pdfSize = 0;
  let pdfMime = "application/pdf";
  let coverImagePath = "";
  let coverImageUrl: string | undefined = undefined;

  try {
    if (manuscriptObjectPath) {
      // 1. Direct-to-storage path: verify object in storage
      const verified = await verifyUploadedPublishingObject({
        bucket: "published-articles",
        objectPath: manuscriptObjectPath,
        expectedJournalSlug: journal.slug,
        category: "manuscript",
      });
      pdfPath = manuscriptObjectPath;
      pdfSize = verified.sizeBytes;
      pdfName =
        manuscriptOriginalFileName ||
        manuscriptObjectPath.split("/").pop() ||
        "manuscript.pdf";
      pdfMime = verified.mimeType;

      if (coverImageObjectPath) {
        await verifyUploadedPublishingObject({
          bucket: "published-articles",
          objectPath: coverImageObjectPath,
          expectedJournalSlug: journal.slug,
          category: "cover",
        });
        coverImagePath = coverImageObjectPath;
        coverImageUrl = storage.getPublicUrl(
          "published-articles",
          coverImageObjectPath,
        );
      }
    } else {
      // 2. Fallback for backwards compatibility with multipart File uploads
      if (manuscriptPdf && manuscriptPdf.size > 0) {
        const pdfArrayBuffer = await manuscriptPdf.arrayBuffer();
        const pdfBuffer = Buffer.from(pdfArrayBuffer);
        const pdfFileName = manuscriptPdf.name.replace(/[^a-zA-Z0-9.-]/g, "_");
        pdfPath = `published-legacy/${journal.slug}/${Date.now()}_${pdfFileName}`;
        pdfName = manuscriptPdf.name;
        pdfSize = manuscriptPdf.size;
        pdfMime = manuscriptPdf.type || "application/pdf";

        try {
          await storage.upload("published-articles", pdfPath, pdfBuffer, {
            contentType: pdfMime,
            upsert: true,
          });
        } catch (pdfUploadError) {
          return {
            error: `Failed to upload manuscript PDF: ${pdfUploadError instanceof Error ? pdfUploadError.message : String(pdfUploadError)}`,
          };
        }
      }

      // Optional Cover Image upload
      if (coverImageFile && coverImageFile.size > 0) {
        const imgArrayBuffer = await coverImageFile.arrayBuffer();
        const imgBuffer = Buffer.from(imgArrayBuffer);
        const imgFileName = coverImageFile.name.replace(/[^a-zA-Z0-9.-]/g, "_");
        const imgPath = `published-covers/${journal.slug}/${Date.now()}_${imgFileName}`;

        try {
          await storage.upload("published-articles", imgPath, imgBuffer, {
            contentType: coverImageFile.type || "image/jpeg",
            upsert: true,
          });
          coverImagePath = imgPath;
          coverImageUrl = storage.getPublicUrl("published-articles", imgPath);
        } catch {
          // Non-fatal cover upload failure
        }
      }
    }
  } catch (err: unknown) {
    return {
      error: `Storage upload error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let updatedArticleSlug = existingArticle.slug;
  let updatedIssueId = existingArticle.issueId;
  const journalIds = manageableJournalIds(user);

  try {
    const updated = await updateDirectLegacyArticle({
      articleId,
      journalIds,
      adminId: user.id,
      title,
      abstract,
      keywords,
      volume,
      issue,
      year,
      pageStart,
      pageEnd,
      doi,
      coverImageUrl,
      publishedAt,
      issueOrder,
      manuscriptFile: pdfPath
        ? {
            bucket: "published-articles",
            objectPath: pdfPath,
            originalFileName: pdfName || "manuscript.pdf",
            sizeBytes: pdfSize,
            mimeType: pdfMime,
          }
        : null,
      authors,
    });
    updatedArticleSlug = updated.slug;
    updatedIssueId = updated.issueId;
  } catch (err: unknown) {
    const uploadedPaths = [pdfPath, coverImagePath].filter(Boolean);
    if (uploadedPaths.length > 0) {
      try {
        await storage.remove("published-articles", uploadedPaths);
      } catch (cleanupErr) {
        console.error(
          "Update storage cleanup failed:",
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        );
      }
    }
    let message = "Failed to update article. Please try again.";
    if (err instanceof Error) {
      if (
        err.message.includes("Unique constraint failed") ||
        err.message.includes("invocation")
      ) {
        message =
          "A unique record conflict was encountered. Please check the volume, issue, or DOI.";
      } else if (
        !err.message.includes("\n") &&
        !err.message.includes("PrismaClient") &&
        !err.message.includes("/")
      ) {
        message = err.message;
      }
    }
    return { error: message };
  }

  invalidateArticlePublicCaches({
    slug: updatedArticleSlug,
    previousSlug:
      existingArticle.slug !== updatedArticleSlug
        ? existingArticle.slug
        : undefined,
    journalSlug: journal.slug,
    issueId: updatedIssueId,
    previousIssueId:
      existingArticle.issueId !== updatedIssueId
        ? existingArticle.issueId
        : undefined,
  });
  revalidatePath(`/admin/articles/${articleId}/edit`);

  return { redirectTo: "/admin/articles?success=updated" };
}
