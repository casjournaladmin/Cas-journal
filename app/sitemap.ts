import type { MetadataRoute } from "next";
import { prisma } from "@/lib/db/prisma";
import { getBaseUrl } from "@/lib/config/site";
import { CAS_STATIC_PAGES } from "@/lib/config/cas-pages";
import {
  CANONICAL_JOURNAL_ORDER,
  resolveCanonicalJournalSlug,
} from "@/lib/editorial/editorial-board-data";

export const revalidate = 86400;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getBaseUrl();

  // Static core routes including canonical informational and policy pages
  const staticPaths = [
    "",
    "/about",
    "/editorial-board",
    "/current-issue",
    "/archives",
    "/announcements",
    "/submit",
    "/submissions",
    "/apply-reviewer",
    "/contact",
    ...Object.keys(CAS_STATIC_PAGES).map((slug) => `/${slug}`),
  ];

  const staticRoutes: MetadataRoute.Sitemap = staticPaths.map((route) => ({
    url: `${baseUrl}${route}`,
    lastModified: new Date(),
    changeFrequency: "weekly" as const,
    priority: route === "" ? 1.0 : 0.8,
  }));

  // Fetch active canonical journals strictly within CANONICAL_JOURNAL_ORDER
  let journalSlugs: readonly string[] = CANONICAL_JOURNAL_ORDER;
  try {
    const activeJournals = await prisma.journal.findMany({
      where: {
        isActive: true,
        slug: { in: [...CANONICAL_JOURNAL_ORDER] },
      },
      select: { slug: true, updatedAt: true },
    });
    if (activeJournals.length > 0) {
      journalSlugs = activeJournals.map((j) => j.slug);
    }
  } catch {
    // Fall back to canonical slugs
  }

  const journalRoutes: MetadataRoute.Sitemap = journalSlugs.map((slug) => ({
    url: `${baseUrl}/journals/${slug}`,
    lastModified: new Date(),
    changeFrequency: "weekly" as const,
    priority: 0.85,
  }));

  // Dynamic published issue & article routes (strictly scoped to active canonical journals)
  let issueRoutes: MetadataRoute.Sitemap = [];
  let articleRoutes: MetadataRoute.Sitemap = [];
  try {
    const [publishedIssues, publishedArticles] = await Promise.all([
      prisma.issue.findMany({
        where: {
          isPublished: true,
          articles: { some: { isPublished: true } },
          volume: {
            journal: {
              isActive: true,
              slug: { in: [...CANONICAL_JOURNAL_ORDER] },
            },
          },
        },
        select: {
          id: true,
          updatedAt: true,
          publishedAt: true,
          volume: {
            select: {
              journal: { select: { slug: true } },
            },
          },
          articles: {
            where: { isPublished: true },
            select: { updatedAt: true, publishedAt: true },
            orderBy: { updatedAt: "desc" },
            take: 1,
          },
        },
      }),
      prisma.article.findMany({
        where: {
          isPublished: true,
          issue: {
            volume: {
              journal: {
                isActive: true,
                slug: { in: [...CANONICAL_JOURNAL_ORDER] },
              },
            },
          },
        },
        select: { slug: true, updatedAt: true, publishedAt: true },
      }),
    ]);

    issueRoutes = publishedIssues.map((issue) => {
      const canonicalSlug = resolveCanonicalJournalSlug(
        issue.volume.journal.slug,
      );
      const latestArticle = issue.articles[0];
      const candidateDates = [
        issue.updatedAt,
        issue.publishedAt,
        latestArticle?.updatedAt,
        latestArticle?.publishedAt,
      ].filter((d): d is Date => d instanceof Date);

      const lastModified =
        candidateDates.length > 0
          ? new Date(Math.max(...candidateDates.map((d) => d.getTime())))
          : new Date();

      return {
        url: `${baseUrl}/journals/${canonicalSlug}/issues/${issue.id}`,
        lastModified,
        changeFrequency: "monthly" as const,
        priority: 0.85,
      };
    });

    articleRoutes = publishedArticles.map((article) => ({
      url: `${baseUrl}/articles/${article.slug}`,
      lastModified: article.updatedAt || article.publishedAt || new Date(),
      changeFrequency: "monthly" as const,
      priority: 0.9,
    }));
  } catch {
    // DB unreachable fallback
  }

  return [...staticRoutes, ...journalRoutes, ...issueRoutes, ...articleRoutes];
}
