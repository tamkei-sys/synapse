#!/usr/bin/env bash
# Dump the SYNAPSE database to a file on the host (ADR-0014 addendum).
# Run ON the host, normally from synapse-backup.timer:
#
#   bash /opt/synapse/app/infra/vps-docker/backup.sh
#
# Writes /opt/synapse/backups/synapse_prod-<YYYYmmdd-HHMMSS>.dump in pg_dump's
# custom format (the same format the host move used; restore with pg_restore).
# The dump is the whole deployment state worth keeping: page bodies, Yjs state
# and inline images all live in Postgres. The Typesense index is rebuilt from
# the DB (apps/api/scripts/reindex-search.mjs) and secrets are regenerated on a
# new host, so neither is backed up.
#
# A dump is only kept once pg_restore can read its table of contents, so a
# truncated file never replaces a good one. The newest SYNAPSE_BACKUP_KEEP
# dumps (default 14) are kept; older ones are deleted.
set -euo pipefail

BASE="${SYNAPSE_BASE:-/opt/synapse}"
DIR="$BASE/backups"
KEEP="${SYNAPSE_BACKUP_KEEP:-14}"
CONTAINER="${SYNAPSE_PG_CONTAINER:-synapse-postgres-1}"

case "$KEEP" in
  '' | *[!0-9]* | 0) echo "SYNAPSE_BACKUP_KEEP must be a positive integer" >&2; exit 1 ;;
esac

mkdir -p "$DIR"
chmod 700 "$DIR"
umask 077

OUT="$DIR/synapse_prod-$(date +%Y%m%d-%H%M%S).dump"
TMP="$OUT.partial"
trap 'rm -f "$TMP"' EXIT

docker exec "$CONTAINER" pg_dump -U synapse -d synapse_prod \
  --format=custom --no-owner --no-privileges > "$TMP"

# Reject an empty or unreadable archive before it counts as a backup.
[ -s "$TMP" ] || { echo "backup failed: empty dump" >&2; exit 1; }
ENTRIES="$(docker exec -i "$CONTAINER" pg_restore --list < "$TMP" | grep -c 'TABLE DATA' || true)"
[ "$ENTRIES" -gt 0 ] || { echo "backup failed: dump has no table data" >&2; exit 1; }

mv "$TMP" "$OUT"
trap - EXIT

# Retention: newest $KEEP stay. Names sort chronologically, so no mtime games.
find "$DIR" -maxdepth 1 -type f -name 'synapse_prod-*.dump' | sort -r \
  | tail -n "+$((KEEP + 1))" | while IFS= read -r old; do
  rm -f -- "$old"
  echo "pruned $(basename "$old")"
done

echo "backup ok: $(basename "$OUT") ($(du -h "$OUT" | cut -f1), ${ENTRIES} tables, keeping newest ${KEEP})"
