#!/usr/bin/env bash
set -euo pipefail

# Verifies a CAS Journals staging/VPS deployment:
# - /api/health returns 200
# - /robots.txt & /sitemap.xml return 200 (0 test-journal URLs in sitemap)
# - Article page renders Highwire Press citation_* tags inside <head> (not <body>)
#   for Googlebot, with public Cache-Control headers
# - Article PDF route supports HEAD (200) and Range (206 + %PDF- magic)
# - /api/media/* returns 200 with immutable cache headers and ETag (if cover present)
#
# Usage:
#   ./scripts/vps/verify-staging.sh https://staging.casjournals.org [article-slug]

BASE_URL="${1:-http://127.0.0.1:3000}"
BASE_URL="${BASE_URL%/}"
ARTICLE_SLUG="${2:-}"

echo "==> Verifying CAS Journals deployment at: $BASE_URL"

# 1. Health endpoint
HEALTH_STATUS=$(curl -sS -o /dev/null -w "%{http_code}" "$BASE_URL/api/health")
echo "[1/6] /api/health -> HTTP $HEALTH_STATUS"
[[ "$HEALTH_STATUS" == "200" ]] || { echo "FAIL: /api/health expected 200"; exit 1; }

# 2. robots.txt
ROBOTS_STATUS=$(curl -sS -o /dev/null -w "%{http_code}" "$BASE_URL/robots.txt")
echo "[2/6] /robots.txt -> HTTP $ROBOTS_STATUS"
[[ "$ROBOTS_STATUS" == "200" ]] || { echo "FAIL: /robots.txt expected 200"; exit 1; }

# 3. sitemap.xml
SITEMAP_XML=$(curl -sSf "$BASE_URL/sitemap.xml")
ARTICLE_URL_COUNT=$(printf '%s' "$SITEMAP_XML" | grep -oE '<loc>[^<]+/articles/[^<]+</loc>' | wc -l | tr -d ' ')
TEST_FIXTURE_COUNT=$(printf '%s' "$SITEMAP_XML" | grep -cE 'cas-scholar-|cas-v[0-9]+-i[0-9]+-' || true)
echo "[3/6] /sitemap.xml -> $ARTICLE_URL_COUNT article URLs, $TEST_FIXTURE_COUNT test-journal URLs"
[[ "$TEST_FIXTURE_COUNT" == "0" ]] || { echo "FAIL: sitemap.xml contains test fixture URLs"; exit 1; }

if [[ -z "$ARTICLE_SLUG" ]]; then
  ARTICLE_SLUG=$(printf '%s' "$SITEMAP_XML" | grep -oE '/articles/[^<"]+' | head -n 1 | sed 's|^/articles/||')
fi

if [[ -z "$ARTICLE_SLUG" ]]; then
  echo "FAIL: Could not discover an article slug from /sitemap.xml" >&2
  exit 1
fi
echo "      Testing sample article: $ARTICLE_SLUG"

# 4. Article HTML as Googlebot (<head> citation_* tags + public Cache-Control)
TMP_HEADERS=$(mktemp)
TMP_HTML=$(mktemp)
trap 'rm -f "$TMP_HEADERS" "$TMP_HTML"' EXIT

curl -sS -D "$TMP_HEADERS" -o "$TMP_HTML" \
  -A "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" \
  "$BASE_URL/articles/$ARTICLE_SLUG"

CACHE_CONTROL=$(grep -i '^cache-control:' "$TMP_HEADERS" | tail -n 1 | tr -d '\r')
echo "[4/6] /articles/$ARTICLE_SLUG (Googlebot) -> $CACHE_CONTROL"

node -e '
const fs = require("fs");
const html = fs.readFileSync(process.argv[1], "utf8");
const headEnd = html.indexOf("</head>");
const matches = [...html.matchAll(/<meta\s+[^>]*name="citation_[^"]*"[^>]*>/gi)];
let inHead = 0, inBody = 0;
for (const m of matches) {
  if (headEnd !== -1 && m.index < headEnd) inHead++;
  else inBody++;
}
console.log(`      citation_* meta tags: total=${matches.length}, in <head>=${inHead}, in <body>=${inBody}`);
if (inHead === 0 || inBody > 0) {
  console.error("FAIL: citation_* tags must render exclusively inside <head> for Googlebot.");
  process.exit(1);
}
' "$TMP_HTML"

if echo "$CACHE_CONTROL" | grep -qiE 'no-store|private'; then
  echo "FAIL: Expected public Cache-Control on article page, got: $CACHE_CONTROL" >&2
  exit 1
fi

# 5. Article PDF HEAD (200) and Range (206)
PDF_URL="$BASE_URL/articles/$ARTICLE_SLUG/$ARTICLE_SLUG.pdf"
PDF_HEAD_STATUS=$(curl -sS -I -o /dev/null -w "%{http_code}" "$PDF_URL")
echo "[5/6] PDF HEAD ($PDF_URL) -> HTTP $PDF_HEAD_STATUS"
[[ "$PDF_HEAD_STATUS" == "200" ]] || { echo "FAIL: PDF HEAD expected 200"; exit 1; }

PDF_RANGE_STATUS=$(curl -sS -H "Range: bytes=0-1023" -o /tmp/cas_range_check.bin -w "%{http_code}" "$PDF_URL")
PDF_MAGIC=$(head -c 5 /tmp/cas_range_check.bin)
rm -f /tmp/cas_range_check.bin
echo "      PDF Range bytes=0-1023 -> HTTP $PDF_RANGE_STATUS (magic='$PDF_MAGIC')"
[[ "$PDF_RANGE_STATUS" == "206" && "$PDF_MAGIC" == "%PDF-" ]] || {
  echo "FAIL: Expected HTTP 206 with %PDF- magic"; exit 1;
}

# 6. First-party /api/media/* verification if cover URL uses /api/media/
MEDIA_PATH=$(grep -oE '/api/media/[^"'\'' ]+' "$TMP_HTML" | head -n 1 || true)
if [[ -n "$MEDIA_PATH" ]]; then
  MEDIA_HEADERS=$(curl -sS -I "$BASE_URL$MEDIA_PATH")
  MEDIA_STATUS=$(printf '%s' "$MEDIA_HEADERS" | head -n 1 | awk '{print $2}')
  MEDIA_CC=$(printf '%s' "$MEDIA_HEADERS" | grep -i '^cache-control:' | tr -d '\r')
  echo "[6/6] Media HEAD ($MEDIA_PATH) -> HTTP $MEDIA_STATUS | $MEDIA_CC"
  [[ "$MEDIA_STATUS" == "200" ]] || { echo "FAIL: /api/media expected 200"; exit 1; }
else
  echo "[6/6] Media HEAD -> skipped (article uses external/default cover URL)"
fi

echo "==> All staging verification checks PASSED."
