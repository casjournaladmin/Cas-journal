import type { ArchiveIssueGroup } from "@/components/public/issue-archive-explorer";
import {
  getJournalMetadata,
  getJournalOrderPriority,
  resolveCanonicalJournalSlug,
} from "@/lib/editorial/editorial-board-data";

/**
 * Lightweight SSR Journal -> Volume -> Issue directory designed for Google Scholar
 * and academic crawlers. Keeps browse pages well under 150 KB and 100 links by
 * linking to dedicated per-issue Table of Contents pages (/journals/[slug]/issues/[issueId])
 * rather than inlining hundreds of individual article links on a single page.
 */
export function CrawlableIssueDirectory({
  issueGroups,
}: {
  issueGroups: ArchiveIssueGroup[];
}) {
  if (!issueGroups || issueGroups.length === 0) {
    return null;
  }

  const totalArticles = issueGroups.reduce(
    (acc, g) => acc + (g.articleCount ?? g.articles.length),
    0,
  );

  const journalMap = new Map<
    string,
    {
      canonicalSlug: string;
      displayName: string;
      volumes: Map<
        string,
        {
          number: number;
          year: number;
          issues: Array<{
            id: string;
            number: number;
            articleCount: number;
          }>;
        }
      >;
    }
  >();

  for (const group of issueGroups) {
    const journal = group.issue.volume.journal;
    const canonicalSlug = resolveCanonicalJournalSlug(journal.slug);
    const meta = getJournalMetadata(canonicalSlug);
    const displayName = meta?.title || journal.name;

    let journalEntry = journalMap.get(canonicalSlug);
    if (!journalEntry) {
      journalEntry = {
        canonicalSlug,
        displayName,
        volumes: new Map(),
      };
      journalMap.set(canonicalSlug, journalEntry);
    }

    const volKey = `${group.issue.volume.year}-${group.issue.volume.number}`;
    let volEntry = journalEntry.volumes.get(volKey);
    if (!volEntry) {
      volEntry = {
        number: group.issue.volume.number,
        year: group.issue.volume.year,
        issues: [],
      };
      journalEntry.volumes.set(volKey, volEntry);
    }

    volEntry.issues.push({
      id: group.issue.id,
      number: group.issue.number,
      articleCount: group.articleCount ?? group.articles.length,
    });
  }

  const orderedJournals = Array.from(journalMap.values()).sort((a, b) => {
    const diff =
      getJournalOrderPriority(a.canonicalSlug) -
      getJournalOrderPriority(b.canonicalSlug);
    if (diff !== 0) return diff;
    return a.displayName.localeCompare(b.displayName);
  });

  return (
    <section
      aria-label="Academic Issue Index"
      data-crawler-index="google-scholar"
      className="mt-12 rounded-[var(--radius-lg)] border border-[color:var(--color-border)] bg-[color:var(--color-surface-raised)] p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-base font-bold text-[color:var(--color-foreground)]">
        <h2 className="flex flex-wrap items-center gap-2 font-serif text-lg font-bold">
          <span>Published Volumes &amp; Issues Index</span>
          <span className="rounded-full border border-[color:var(--color-border)] bg-[color:var(--color-surface)] px-2.5 py-0.5 font-mono text-xs font-medium text-[color:var(--color-accent)]">
            {issueGroups.length}{" "}
            {issueGroups.length === 1 ? "Issue" : "Issues"} · {totalArticles}{" "}
            {totalArticles === 1 ? "Article" : "Articles"}
          </span>
        </h2>
      </div>

      <p className="mt-3 text-xs leading-relaxed text-[color:var(--color-muted)]">
        Structured index of published journal volumes and issues. Select any
        issue to view its complete Table of Contents, abstracts, and full-text
        PDF manuscripts.
      </p>

      <div className="mt-6 space-y-6 divide-y divide-[color:var(--color-border)]">
        {orderedJournals.map((journal) => {
          const orderedVolumes = Array.from(journal.volumes.values()).sort(
            (a, b) => b.year - a.year || b.number - a.number,
          );

          return (
            <div
              key={`crawler-journal-${journal.canonicalSlug}`}
              className="pt-6 first:pt-0"
            >
              <h3 className="text-xs font-bold tracking-wide text-[color:var(--color-accent)] uppercase">
                <a
                  href={`/journals/${journal.canonicalSlug}`}
                  className="hover:underline"
                >
                  {journal.displayName}
                </a>
              </h3>

              <ul className="mt-3 space-y-2 text-xs">
                {orderedVolumes.map((vol) => {
                  const orderedIssues = [...vol.issues].sort(
                    (a, b) => b.number - a.number,
                  );

                  return (
                    <li
                      key={`crawler-vol-${journal.canonicalSlug}-${vol.year}-${vol.number}`}
                      className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[color:var(--color-foreground)]"
                    >
                      <span className="font-mono font-semibold text-[color:var(--color-subtle)]">
                        Vol. {vol.number} ({vol.year}):
                      </span>
                      {orderedIssues.map((iss, idx) => (
                        <span
                          key={`crawler-issue-${iss.id}`}
                          className="inline-flex items-baseline gap-1"
                        >
                          {idx > 0 ? (
                            <span className="text-[color:var(--color-subtle)]">
                              ·
                            </span>
                          ) : null}
                          <a
                            href={`/journals/${journal.canonicalSlug}/issues/${iss.id}`}
                            className="font-semibold text-[color:var(--color-foreground)] hover:text-[color:var(--color-accent)] hover:underline"
                          >
                            Issue {iss.number}
                          </a>
                          <span className="font-mono text-[11px] text-[color:var(--color-muted)]">
                            ({iss.articleCount}{" "}
                            {iss.articleCount === 1 ? "article" : "articles"})
                          </span>
                        </span>
                      ))}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}
