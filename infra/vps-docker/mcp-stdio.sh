#!/usr/bin/env bash
# SYNAPSE MCP server entry for SSH-stdio clients, Docker-tenant flavour
# (ADR-0014). A local Claude Code config spawns this over SSH — MCP speaks
# JSON-RPC on stdio, which pipes through SSH and `docker exec -i` unchanged:
#
#   { "command": "ssh",
#     "args": ["-o", "BatchMode=yes", "<ssh-host>", "bash",
#              "/opt/synapse/app/infra/vps-docker/mcp-stdio.sh"] }
#
# The MCP process runs INSIDE the sync container: it inherits DATABASE_URL,
# the Typesense coordinates and SYNC_INTERNAL_URL/SECRET from that service, and
# reaches the internal doc-write API over the container's own loopback
# (ADR-0011 stays loopback-only). Only the API token comes from the host file
# /opt/synapse/env/mcp.env; it is forwarded by name (`-e VAR`), so its value
# never appears in a process argument list.
set -euo pipefail

BASE="${SYNAPSE_BASE:-/opt/synapse}"
CONTAINER="${SYNAPSE_SYNC_CONTAINER:-synapse-sync-1}"

if [ ! -f "$BASE/env/mcp.env" ]; then
  echo "mcp.env not found under $BASE/env — issue an MCP token first" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source "$BASE/env/mcp.env"
set +a

# Optional, forwarded by name only when set on this side (e.g. the client runs
# `ssh <host> SYNAPSE_MCP_PROFILE=pm,docs bash .../mcp-stdio.sh`):
#   SYNAPSE_MCP_PROFILE  tool groups to expose (default: full)
#   SYNAPSE_MCP_CONFIRM  1 = destructive tools need preview -> confirm
exec docker exec -i -e SYNAPSE_API_TOKEN -e SYNAPSE_MCP_PROFILE -e SYNAPSE_MCP_CONFIRM \
  "$CONTAINER" node /app/apps/mcp/dist/index.js
