import type { Metadata } from "next";
import Link from "next/link";
import { JournalNavigation } from "@/components/journal/journal-navigation";
import { CrawlableIssueDirectory } from "@/components/public/crawlable-issue-directory";
import {
  type ArchiveIssueGroup,
  IssueArchiveExplorer,
} from "@/components/public/issue-archive-explorer";
import { Container } from "@/components/ui/container";
import { publicSubmissionEntryPath } from "@/lib/auth/submission-entry";
import { prisma } from "@/lib/db/prisma";
import {
  CANONICAL_JOURNAL_ORDER,
  getJournalDbSlugs,
  getJournalMetadata,
  getJournalOrderPriority,
  resolveCanonicalJournalSlug,
} from "@/lib/editorial/editorial-board-data";
import { getJournalActivationMap } from "@/lib/editorial/journal-activation";
import { resolvePublicMediaUrl } from "@/lib/storage/media-url";

export const metadata: Metadata = {
  title: "Current Issues — CAS Journals",
  description:
    "Explore the latest peer-reviewed volumes and newly published academic research papers.",
  alternates: {
    canonical: "/current-issue",
  },
};

export const revalidate = 3600;

export default async function CurrentIssuePage({
  searchParams,
}: {
  searchParams?: Promise<{ journal?: string }>;
}) {
  const { journal } = (await searchParams) ?? {};
  const canonical = journal ? resolveCanonicalJournalSlug(journal) : null;
  const dbSlugs = canonical ? getJournalDbSlugs(canonical) : null;
  const journalMeta = canonical ? getJournalMetadata(canonical) : null;

  const [allActiveJournals, activationMap] = await Promise.all([
    prisma.journal.findMany({
      where: {
        isActive: true,
        slug: { in: [...CANONICAL_JOURNAL_ORDER] },
      },
      select: {
        id: true,
        name: true,
        slug: true,
        shortName: true,
      },
      orderBy: { name: "asc" },
    }),
    getJournalActivationMap(),
  ]);

  const hasActiveJournals = Object.values(activationMap).some(Boolean);

  const targetJournalSlugs = canonical
    ? [canonical]
    : (allActiveJournals.length > 0
        ? allActiveJournals
            .filter((j) => activationMap[j.slug] !== false)
            .sort(
              (a, b) =>
                getJournalOrderPriority(a.slug) -
                getJournalOrderPriority(b.slug),
            )
            .map((j) => resolveCanonicalJournalSlug(j.slug))
        : [...CANONICAL_JOURNAL_ORDER]);

  // Fetch only the latest published issue per active journal (omitting full abstracts from client props)
  const latestIssues = await Promise.all(
    targetJournalSlugs.map((jSlug) =>
      prisma.issue.findFirst({
        where: {
          isPublished: true,
          volume: {
            journal: {
              slug: { in: getJournalDbSlugs(jSlug) },
            },
          },
          articles: { some: { isPublished: true } },
        },
        orderBy: [
          { volume: { year: "desc" } },
          { volume: { number: "desc" } },
          { number: "desc" },
        ],
        select: {
          id: true,
          number: true,
          isClosed: true,
          volume: {
            select: {
              id: true,
              number: true,
              year: true,
              journal: {
                select: {
                  name: true,
                  slug: true,
                  shortName: true,
                  department: { select: { name: true } },
                },
              },
            },
          },
          articles: {
            where: { isPublished: true },
            orderBy: [
              { issueOrder: "asc" },
              { pageStart: "asc" },
              { publishedAt: "desc" },
            ],
            select: {
              id: true,
              title: true,
              slug: true,
              doi: true,
              pageStart: true,
              pageEnd: true,
              issueOrder: true,
              coverImageUrl: true,
              authors: {
                orderBy: { position: "asc" },
                select: {
                  id: true,
                  fullName: true,
                  position: true,
                },
              },
            },
          },
        },
      }),
    ),
  );

  const issueGroups: ArchiveIssueGroup[] = latestIssues
    .filter((iss): iss is NonNullable<typeof iss> => Boolean(iss))
    .map((iss) => {
      const firstCover = iss.articles.find(
        (a) => a.coverImageUrl,
      )?.coverImageUrl;

      return {
        issue: {
          id: iss.id,
          number: iss.number,
          isClosed: iss.isClosed,
          volume: iss.volume,
        },
        coverImageUrl: resolvePublicMediaUrl(firstCover) ?? null,
        articleCount: iss.articles.length,
        articles: iss.articles.map((a) => ({
          id: a.id,
          title: a.title,
          slug: a.slug,
          doi: a.doi,
          pageStart: a.pageStart,
          pageEnd: a.pageEnd,
          issueOrder: a.issueOrder,
          authors: a.authors,
        })),
      };
    });

  return (
    <div className="space-y-12 pb-24">
      <header className="cas-page-hero cas-page-hero-current">
        <div className="cas-page-hero-inner">
          <div className="cas-breadcrumbs">
            <Link href="/">Home</Link>
            {journalMeta ? (
              <>
                <span className="sep">/</span>
                <Link href={`/journals/${journalMeta.slug}`}>
                  {journalMeta.shortName}
                </Link>
              </>
            ) : null}
            <span className="sep">/</span>
            <span>Current Issue</span>
          </div>
          <h1 className="cas-page-title">
            {journalMeta
              ? `${journalMeta.shortName} Current Issue`
              : "Current Issue"}
          </h1>
          <p className="cas-page-desc">
            {journalMeta
              ? `Continuous rolling publication of peer-reviewed research papers for ${journalMeta.title}.`
              : "Continuous rolling publication of peer-reviewed research papers, structured reviews, and case studies across CASJOURNALS."}
          </p>
        </div>
      </header>

      {journalMeta ? (
        <JournalNavigation
          journalSlug={journalMeta.slug}
          shortName={journalMeta.shortName}
        />
      ) : null}

      <section>
        <Container>
          {issueGroups.length === 0 ? (
            <div className="cas-main-card cas-prose mx-auto max-w-4xl">
              <div className="cas-callout">
                <div className="cas-callout-title">
                  Continuous Rolling Publication Model
                </div>
                <p>
                  CASJOURNALS operates on a continuous rolling publication
                  model. Accepted original research papers, structured reviews,
                  and scholarly case studies are typeset, assigned Crossref
                  DOIs, and published online immediately upon final editorial
                  sign-off.
                </p>
              </div>

              <h2>
                {hasActiveJournals
                  ? "Open Call for Volume 1 (2026)"
                  : "Inaugural Volume 1 (2026) in Preparation"}
              </h2>
              {hasActiveJournals ? (
                <p>
                  Manuscript submissions are actively accepted across our
                  operational disciplinary journals:{" "}
                  <strong>
                    Existentia: Concrescence Journal of Arts and Humanities
                  </strong>
                  ,{" "}
                  <strong>
                    Concrescence Journal of Multi-Disciplinary Research
                  </strong>
                  , <strong>Izu: Journal of Critical Perspectives</strong>, and{" "}
                  <strong>The Polis: Journal of Political Studies</strong>.
                </p>
              ) : (
                <p>
                  Editorial preparations for the inaugural Volume 1 (2026) are
                  underway across CASJOURNALS. Formal manuscript submissions
                  will open shortly for our four disciplinary journals:{" "}
                  <strong>
                    Existentia: Concrescence Journal of Arts and Humanities
                  </strong>
                  ,{" "}
                  <strong>
                    Concrescence Journal of Multi-Disciplinary Research
                  </strong>
                  , <strong>Izu: Journal of Critical Perspectives</strong>, and{" "}
                  <strong>The Polis: Journal of Political Studies</strong>.
                  Authors may review the submission guidelines and checklist to
                  prepare their manuscripts in advance.
                </p>
              )}

              <div className="mt-6 flex flex-wrap gap-3">
                {hasActiveJournals ? (
                  <Link
                    href={publicSubmissionEntryPath}
                    className="cas-btn-primary"
                  >
                    Submit to Current Volume
                  </Link>
                ) : (
                  <Link href="/author-guidelines" className="cas-btn-primary">
                    Review Author Guidelines
                  </Link>
                )}
                <Link href="/archives" className="cas-btn-secondary">
                  Browse Archives
                </Link>
              </div>
            </div>
          ) : (
            <>
              <IssueArchiveExplorer issueGroups={issueGroups} />
              <CrawlableIssueDirectory issueGroups={issueGroups} />
            </>
          )}
        </Container>
      </section>
    </div>
  );
}
