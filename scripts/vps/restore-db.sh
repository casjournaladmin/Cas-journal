#!/usr/bin/env bash
set -euo pipefail

# Restores a CAS Journals PostgreSQL 17 custom-format (.dump) archive into a
# target PostgreSQL 17 database and verifies core table row counts & FK integrity.
#
# Usage:
#   TARGET_DATABASE_URL="postgresql://..." ./scripts/vps/restore-db.sh /path/to/casjournals_public.dump

DUMP_FILE="${1:-}"
TARGET_DB_URL="${TARGET_DATABASE_URL:-}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
PSQL_BIN="${PSQL_BIN:-psql}"

if [[ -z "$DUMP_FILE" || ! -f "$DUMP_FILE" ]]; then
  echo "Usage: TARGET_DATABASE_URL=<postgres-uri> $0 <path-to-.dump-archive>" >&2
  exit 1
fi

if [[ -z "$TARGET_DB_URL" ]]; then
  echo "Error: TARGET_DATABASE_URL environment variable is required." >&2
  exit 1
fi

if ! command -v "$PG_RESTORE_BIN" >/dev/null 2>&1; then
  echo "Error: pg_restore binary not found ($PG_RESTORE_BIN)." >&2
  exit 1
fi

if ! command -v "$PSQL_BIN" >/dev/null 2>&1; then
  echo "Error: psql binary not found ($PSQL_BIN)." >&2
  exit 1
fi

echo "==> Verifying archive TOC with $PG_RESTORE_BIN --list..."
TOC_COUNT=$("$PG_RESTORE_BIN" --list "$DUMP_FILE" | grep -cE '^[0-9]+;')
echo "    Archive TOC entries: $TOC_COUNT"

echo "==> Restoring archive into target database..."
"$PG_RESTORE_BIN" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  --dbname="$TARGET_DB_URL" \
  "$DUMP_FILE"

echo "==> Verifying restored row counts and referential integrity..."
"$PSQL_BIN" "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -At <<'SQL'
SELECT 'PG_VERSION|' || version();
SELECT 'Article|' || count(*) FROM public."Article";
SELECT 'ArticleAuthor|' || count(*) FROM public."ArticleAuthor";
SELECT 'ArticleFile|' || count(*) FROM public."ArticleFile";
SELECT 'Journal|' || count(*) FROM public."Journal";
SELECT 'Volume|' || count(*) FROM public."Volume";
SELECT 'Issue|' || count(*) FROM public."Issue";
SELECT 'StoredFile|' || count(*) FROM public."StoredFile";
SELECT 'User|' || count(*) FROM public."User";
SELECT 'Submission|' || count(*) FROM public."Submission";
SELECT 'Announcement|' || count(*) FROM public."Announcement";
SELECT 'ORPHAN_ARTICLE_ISSUES|' || count(*)
  FROM public."Article" a
  LEFT JOIN public."Issue" i ON i.id = a."issueId"
  WHERE i.id IS NULL;
SELECT 'ORPHAN_ARTICLE_FILES|' || count(*)
  FROM public."ArticleFile" af
  LEFT JOIN public."StoredFile" sf ON sf.id = af."storedFileId"
  WHERE sf.id IS NULL;
SQL

echo "==> Database restore and verification complete."
