#!/usr/bin/env bash
# Prove that a backup actually restores (ADR-0014 addendum). Run ON the host:
#
#   bash /opt/synapse/app/infra/vps-docker/restore-check.sh [path/to/dump]
#
# Loads the dump (default: the newest in /opt/synapse/backups) into a throwaway
# Postgres container — no network, data on tmpfs, removed on exit — and prints
# its row counts next to the live database's. The live database is only read.
set -euo pipefail

BASE="${SYNAPSE_BASE:-/opt/synapse}"
LIVE="${SYNAPSE_PG_CONTAINER:-synapse-postgres-1}"
SCRATCH="synapse-restore-check"

DUMP="${1:-$(find "$BASE/backups" -maxdepth 1 -type f -name 'synapse_prod-*.dump' | sort -r | head -n 1)}"
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "no dump found (looked in $BASE/backups)" >&2; exit 1; }

COUNTS="select t.table_schema||'.'||t.table_name||'='||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', t.table_schema, t.table_name), false, true, '')))[1]::text from information_schema.tables t where t.table_schema in ('public','drizzle') and t.table_type='BASE TABLE' order by 1"

cleanup() { docker rm -f "$SCRATCH" >/dev/null 2>&1 || true; }
cleanup
trap cleanup EXIT

docker run -d --name "$SCRATCH" --network none --memory 512m \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=synapse -e POSTGRES_DB=synapse_prod \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  pgvector/pgvector:pg16 >/dev/null

# The image runs a socket-only bootstrap server first; TCP on loopback only
# answers once the real server is up.
for _ in $(seq 1 60); do
  docker exec "$SCRATCH" pg_isready -h 127.0.0.1 -U synapse -d synapse_prod >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$SCRATCH" pg_isready -h 127.0.0.1 -U synapse -d synapse_prod >/dev/null

docker exec -i "$SCRATCH" pg_restore -U synapse -d synapse_prod \
  --no-owner --no-privileges --exit-on-error < "$DUMP"

RESTORED="$(docker exec "$SCRATCH" psql -U synapse -d synapse_prod -X -Atc "$COUNTS")"
CURRENT="$(docker exec "$LIVE" psql -U synapse -d synapse_prod -X -Atc "$COUNTS")"

echo "restore ok: $(basename "$DUMP")"
echo "table=rows (restored | live now)"
paste -d '|' <(echo "$RESTORED") <(echo "$CURRENT" | sed 's/^[^=]*=//') | grep -v '=0|0$' | sed 's/|/ | /'
if [ "$RESTORED" = "$CURRENT" ]; then
  echo "row counts match the live database"
else
  echo "row counts differ from the live database (expected if it changed after the dump)"
fi
