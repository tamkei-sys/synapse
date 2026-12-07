#!/usr/bin/env bash
# Issue (or rotate) the MCP API token on the Docker-tenant host (ADR-0014):
#
#   bash /opt/synapse/app/infra/vps-docker/issue-mcp-token.sh <workspace-slug>
#
# The plaintext goes from the container's stdout straight into
# /opt/synapse/env/mcp.env (0600). It is never printed to this terminal — only
# the 8-character suffix is shown. mcp-stdio.sh reads the file afterwards.
set -euo pipefail

SLUG="${1:?usage: issue-mcp-token.sh <workspace-slug>}"
BASE="${SYNAPSE_BASE:-/opt/synapse}"
CONTAINER="${SYNAPSE_SYNC_CONTAINER:-synapse-sync-1}"
OUT="$BASE/env/mcp.env"
TMP="$OUT.tmp"

mkdir -p "$BASE/env"
chmod 700 "$BASE/env"

# Write to a temp file first so a failed issue never truncates a working token.
(umask 077; docker exec "$CONTAINER" node /app/infra/vps-docker/issue-mcp-token.mjs "$SLUG" > "$TMP")
if ! grep -q '^SYNAPSE_API_TOKEN=synapse_' "$TMP"; then
  rm -f "$TMP"
  echo "token issue failed — $OUT left unchanged" >&2
  exit 1
fi
mv "$TMP" "$OUT"
echo "==> Wrote $OUT (0600)"
