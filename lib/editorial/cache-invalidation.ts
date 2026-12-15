import { revalidatePath } from "next/cache";
import { resolveCanonicalJournalSlug } from "@/lib/editorial/editorial-board-data";

export interface InvalidateArticleOptions {
  slug: string;
  previousSlug?: string;
  journalSlug?: string;
  issueId?: string;
  previousIssueId?: string;
}

/**
 * Purges Next.js full-route and edge caches for an article
 * and all its associated public surfaces (landing page, PDF stream,
 * journal landing page, issue TOC page, current issue, archives, and sitemap).
 */
export function invalidateArticlePublicCaches(
  options: InvalidateArticleOptions,
) {
  try {
    const slugs = new Set<string>();
    if (options.slug) slugs.add(options.slug);
    if (options.previousSlug) slugs.add(options.previousSlug);

    for (const s of slugs) {
      revalidatePath(`/articles/${s}`);
      revalidatePath(`/articles/${s}/${s}.pdf`);
      revalidatePath(`/api/articles/${s}/pdf`);
      revalidatePath(`/api/articles/${s}/cover`);
    }

    revalidatePath("/");
    revalidatePath("/current-issue");
    revalidatePath("/archives");
    revalidatePath("/sitemap.xml");
    revalidatePath("/admin/articles");

    if (options.journalSlug) {
      const canonicalSlug = resolveCanonicalJournalSlug(options.journalSlug);
      revalidatePath(`/journals/${canonicalSlug}`);

      const issueIds = new Set<string>();
      if (options.issueId) issueIds.add(options.issueId);
      if (options.previousIssueId) issueIds.add(options.previousIssueId);

      for (const issueId of issueIds) {
        revalidatePath(`/journals/${canonicalSlug}/issues/${issueId}`);
      }
    }
  } catch (err) {
    // Graceful no-op if called outside a Next.js request context (e.g., CLI scripts)
    console.warn("[Cache Invalidation] revalidatePath skipped:", err);
  }
}
