#!/usr/bin/env bash
# Issue (or rotate) an MCP API token on the Docker-tenant host (ADR-0014):
#
#   bash /opt/synapse/app/infra/vps-docker/issue-mcp-token.sh <workspace-slug> \
#     [--label <name>] [--ttl-days <n>|none] [--scopes <a,b,...>]
#
# Defaults: label vps-claude-code, 90 days, scopes read,write. One live token
# per (workspace, label) — re-running with the same label rotates only that one.
#
# The plaintext goes from the container's stdout straight into a 0600 file
# under /opt/synapse/env and is never printed to this terminal — only the
# 8-character suffix is shown:
#   - label vps-claude-code -> env/mcp.env          (read by mcp-stdio.sh)
#   - any other label       -> env/mcp-<label>.env  (for an HTTP client; hand
#     the value to that client's credential field, not to a chat or a log)
set -euo pipefail

SLUG="${1:?usage: issue-mcp-token.sh <workspace-slug> [--label <name>] [--ttl-days <n>|none] [--scopes <a,b,...>]}"
shift
BASE="${SYNAPSE_BASE:-/opt/synapse}"
CONTAINER="${SYNAPSE_SYNC_CONTAINER:-synapse-sync-1}"

# Only the label is read here (to pick the output file); every option is
# validated by issue-mcp-token.mjs.
LABEL="vps-claude-code"
prev=""
for arg in "$@"; do
  case "$arg" in
    --label=*) LABEL="${arg#--label=}" ;;
  esac
  if [ "$prev" = "--label" ]; then LABEL="$arg"; fi
  prev="$arg"
done
case "$LABEL" in
  *[!a-z0-9-]* | "" | -*)
    echo "--label must be 1-40 chars of a-z, 0-9 and \"-\"" >&2
    exit 1
    ;;
esac

if [ "$LABEL" = "vps-claude-code" ]; then
  OUT="$BASE/env/mcp.env"
else
  OUT="$BASE/env/mcp-$LABEL.env"
fi
TMP="$OUT.tmp"

mkdir -p "$BASE/env"
chmod 700 "$BASE/env"

# Write to a temp file first so a failed issue never truncates a working token.
(umask 077; docker exec "$CONTAINER" node /app/infra/vps-docker/issue-mcp-token.mjs "$SLUG" "$@" > "$TMP")
if ! grep -q '^SYNAPSE_API_TOKEN=synapse_' "$TMP"; then
  rm -f "$TMP"
  echo "token issue failed — $OUT left unchanged" >&2
  exit 1
fi
mv "$TMP" "$OUT"
echo "==> Wrote $OUT (0600)"
