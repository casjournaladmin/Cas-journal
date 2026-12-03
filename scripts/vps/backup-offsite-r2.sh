#!/usr/bin/env bash
set -euo pipefail

# Offsite encrypted-in-transit backup of CAS Journals PostgreSQL 17 + local storage
# to Cloudflare R2 under the dedicated prefix:
#   r2:imsufoss-offsite-backups/casjournals/
#
# Required environment variables:
#   DATABASE_URL          - Local PostgreSQL 17 connection URI
# Optional environment variables:
#   LOCAL_STORAGE_ROOT    - Default: /data/casjournals-storage
#   BACKUP_STAGE_DIR      - Default: /var/backups/casjournals
#   RCLONE_REMOTE         - Default: r2:imsufoss-offsite-backups/casjournals
#   LOCAL_RETENTION_DAYS  - Default: 14

DATABASE_URL="${DATABASE_URL:?DATABASE_URL is required}"
LOCAL_STORAGE_ROOT="${LOCAL_STORAGE_ROOT:-/data/casjournals-storage}"
BACKUP_STAGE_DIR="${BACKUP_STAGE_DIR:-/var/backups/casjournals}"
RCLONE_REMOTE="${RCLONE_REMOTE:-r2:imsufoss-offsite-backups/casjournals}"
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-14}"
PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"
RCLONE_BIN="${RCLONE_BIN:-rclone}"

TS=$(date -u +"%Y-%m-%dT%H-%M-%SZ")
DB_OUT_DIR="$BACKUP_STAGE_DIR/database"
MANIFEST_OUT_DIR="$BACKUP_STAGE_DIR/manifests"
DUMP_FILE="$DB_OUT_DIR/casjournals_public_${TS}.dump"
CHECKSUM_FILE="$MANIFEST_OUT_DIR/DB_CHECKSUM_${TS}.sha256"

umask 077
mkdir -p "$DB_OUT_DIR" "$MANIFEST_OUT_DIR"
chmod 700 "$BACKUP_STAGE_DIR" "$DB_OUT_DIR" "$MANIFEST_OUT_DIR"

echo "==> [$TS] Dumping PostgreSQL public schema..."
"$PG_DUMP_BIN" \
  --dbname="$DATABASE_URL" \
  --schema=public \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="$DUMP_FILE"
chmod 600 "$DUMP_FILE"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$DUMP_FILE" > "$CHECKSUM_FILE"
else
  shasum -a 256 "$DUMP_FILE" > "$CHECKSUM_FILE"
fi
chmod 600 "$CHECKSUM_FILE"

echo "==> Uploading database dump & checksum to ${RCLONE_REMOTE}/database/..."
"$RCLONE_BIN" copy "$DUMP_FILE" "${RCLONE_REMOTE}/database/" --transfers=2 --checkers=4
"$RCLONE_BIN" copy "$CHECKSUM_FILE" "${RCLONE_REMOTE}/manifests/" --transfers=2 --checkers=4

if [[ -d "$LOCAL_STORAGE_ROOT" ]]; then
  echo "==> Syncing local storage (${LOCAL_STORAGE_ROOT}) to ${RCLONE_REMOTE}/storage/..."
  "$RCLONE_BIN" sync "$LOCAL_STORAGE_ROOT" "${RCLONE_REMOTE}/storage/" \
    --transfers=4 \
    --checkers=8 \
    --fast-list \
    --exclude="*.tmp"
else
  echo "Warning: LOCAL_STORAGE_ROOT ($LOCAL_STORAGE_ROOT) does not exist; skipping storage sync." >&2
fi

echo "==> Pruning local database dumps older than ${LOCAL_RETENTION_DAYS} days..."
find "$DB_OUT_DIR" -type f -name "*.dump" -mtime "+${LOCAL_RETENTION_DAYS}" -delete
find "$MANIFEST_OUT_DIR" -type f -name "DB_CHECKSUM_*.sha256" -mtime "+${LOCAL_RETENTION_DAYS}" -delete

echo "==> Offsite backup to ${RCLONE_REMOTE} completed successfully."
