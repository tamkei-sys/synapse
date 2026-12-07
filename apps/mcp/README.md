# @synapse/mcp

SYNAPSE Model Context Protocol server — exposes the workspace (PM, docs, databases, chat, inbox, members, AI, cc) to Claude Code and any other MCP-compatible agent.

Two entrypoints share one core (`src/server.ts`):

| Entry | Transport | For | Token |
| --- | --- | --- | --- |
| `dist/index.js` | stdio | A client that can spawn a process — locally, or over SSH on the VPS ([ADR-0014](../../docs/adr/0014-vps-docker-tenant-deployment.md)) | `SYNAPSE_API_TOKEN` env var |
| `dist/http.js` | Streamable HTTP, stateless | A client that can only reach a URL ([ADR-0015](../../docs/adr/0015-mcp-streamable-http.md)) | `Authorization: Bearer …` per request |

## Tools

The catalogue lives in `TOOL_DEFINITIONS` in [src/server.ts](src/server.ts); handlers are in [src/tools.ts](src/tools.ts). A connection only **lists** the tools its token's scopes can call, and only within its profile.

| Group | What it covers |
| --- | --- |
| *(always on)* | `synapse_whoami`, `synapse_get_overview`, `synapse_search`, `synapse_resolve_key` |
| `pm` | Projects, sprints, PBIs, SBIs, dependencies, GitHub issue links, comments, bulk create / bulk status update, reading and writing PBI bodies |
| `docs` | Pages, document bodies (`synapse_get_doc` / `append_doc` / `set_doc`), images, favorites, bookmarks, comments |
| `db` | User-defined databases: columns, rows, cells |
| `chat` | Channels and messages |
| `inbox` | Notifications and reminders |
| `ai` | AI ask / transform / summarize / synthesize |
| `admin` | Members and invitations, audit log, headless cc sessions |

Things worth knowing as a caller:

- **Start with `synapse_whoami`.** It names the workspace, the token (label, scopes, expiry), the transport and the profile — the cheap way to confirm you are pointed at the right workspace before writing.
- **Human keys work as arguments.** Anywhere a tool takes `pbiId` / `sbiId` / `projectId` / `sprintId` / `blockId` / `dependsOnId` (also inside `patch` and bulk `items[]`), pass either the block id or the key — `PBI-42`, `SBI-161`, `PRJ-9`, `SP-3`. A key of the wrong type (`pbiId: "SBI-3"`) is rejected with `INVALID`. Pages have no key.
- **Bulk writes are all-or-nothing** (one transaction, max 50 items) and take `dryRun: true` to validate and report without writing. Run a bulk status update as a dry run first.
- **Profiles** cut the catalogue down: `SYNAPSE_MCP_PROFILE=pm,docs` for stdio, `?profile=pm,docs` on the HTTP URL. Default is `full`. A profile is a convenience filter; permissions are the token's scopes.
- **Destructive tools** carry `destructiveHint`. Where the confirmation flow is on (always over HTTP; `SYNAPSE_MCP_CONFIRM=1` on stdio), the first call returns a preview and a `confirmToken`, and only a repeat of the same call with `confirm: "<token>"` commits (single use, 60 s, bound to the exact arguments).

Every tool call is recorded in the workspace's `audit_log` table — the row carries the actor user, the token id, the tool name, a JSON-safe argument preview, and the outcome. Confirmation previews are recorded too.

### Adding a tool

1. Schema + handler in `src/tools.ts`.
2. In `src/server.ts`: a `TOOL_DEFINITIONS` entry, a `dispatch` case, a `GROUP_MEMBERS` entry (a test fails if a tool has no group), and — for a write — its `WRITE_*_TOOLS` scope set (plus `DESTRUCTIVE_TOOLS` if it destroys or overwrites).
3. Reference arguments named as in `REF_ARG_TYPES` accept human keys automatically.

## HTTP entry

```bash
DATABASE_URL=… MCP_HTTP_PORT=8792 node dist/http.js
```

`POST /mcp[?profile=…]` with `Authorization: Bearer <token>`; `GET /healthz` for liveness. Compared with stdio it is deliberately stricter: tokens **without an expiry are refused**, destructive tools **always** go through preview → confirm, the image tools' local `path` variant is **disabled**, browser `Origin`s are refused unless allow-listed, and each token is limited to 60 requests/min and 10 writes/min (`429` + `Retry-After`).

| Env var | Default | Meaning |
| --- | --- | --- |
| `MCP_HTTP_PORT` / `MCP_HTTP_HOST` | `8792` / `127.0.0.1` | Listen address. Keep it behind the reverse proxy |
| `MCP_HTTP_REQUIRE_EXPIRY` | `1` | Refuse tokens that never expire |
| `MCP_HTTP_CONFIRM` | `1` | Preview → confirm for destructive tools |
| `MCP_ALLOWED_ORIGINS` | *(empty)* | Comma-separated browser origins allowed to call |
| `MCP_HTTP_REQUESTS_PER_MINUTE` / `MCP_HTTP_WRITES_PER_MINUTE` | `60` / `10` | Per-token limits |
| `MCP_HTTP_MAX_BODY_BYTES` | 12 MiB | Request body cap |
| `MCP_TRUSTED_PROXY_HOPS` | `2` | Reverse proxies in front (for per-address auth throttling) |

Production wiring (compose service, nginx route, issuing a client token) is in [infra/vps-docker/README.md](../../infra/vps-docker/README.md).

## Wiring it up in Claude Code

> **Dev-stack shortcut:** on the host, `node apps/mcp/scripts/setup-local-mcp.mjs`
> does all of the below in one shot — it issues a token against the local dev DB
> and writes a gitignored `.mcp.json` at the repo root, including the doc body
> variables from the next section. To generate a config for a cc running
> *inside* the dev container instead, run it in the container (auto-detected) or
> pass `--container`.

1. Open the SYNAPSE web app and head to **API tokens** (`/settings/tokens`).
2. Create a new token. Copy it immediately — it's shown exactly once.
3. Point Claude Code at this server. In your `~/.claude/mcp_settings.json` (or the cc config UI):

```json
{
  "mcpServers": {
    "synapse": {
      "command": "node",
      "args": ["/abs/path/to/synapse/apps/mcp/dist/index.js"],
      "env": {
        "DATABASE_URL": "postgres://synapse:synapse@127.0.0.1:54322/synapse_dev",
        "SYNAPSE_API_TOKEN": "synapse_paste_the_token_here"
      }
    }
  }
}
```

4. Restart cc. You'll see `synapse_*` tools appear in the picker.

## Enabling the doc body tools (`synapse_set_doc` / `synapse_append_doc`)

The two body-editing tools don't write the database directly — they POST to the
sync server's internal doc-write API
([ADR-0011](../../docs/adr/0011-mcp-doc-body-write.md)), which applies the
change to the live Yjs document. They take a `blockId` and accept any block
whose detail view is a document body: a page, or a project / sprint / PBI /
SBI (the body shown on its `/b/` detail page). `pageId` is still accepted as a
legacy alias. The API is reached via two extra env vars on the **MCP server
process**. While they're unset, only these two tools fail (with a clear "not
configured" error); everything else keeps working.

`apps/mcp/scripts/setup-local-mcp.mjs` emits both variables into the repo-root
`.mcp.json` automatically: it copies the secret out of the compose file at
generation time (never printing it) and picks the URL for the target
environment — `http://127.0.0.1:1235` for a host-side server,
`http://localhost:1235` for one inside the dev container (auto-detected, or
force with `--host` / `--container`). The rest of this section is for wiring
any other MCP client by hand.

| Env var | Value for the dev-container setup |
| --- | --- |
| `SYNC_INTERNAL_URL` | `http://127.0.0.1:1235` when the MCP server runs on the host; `http://localhost:1235` when it runs inside the dev container |
| `SYNC_INTERNAL_SECRET` | The value of `services.dev.environment.SYNC_INTERNAL_SECRET` in [.devcontainer/docker-compose.yml](../../.devcontainer/docker-compose.yml) — copy it from there; don't paste it into docs, commits, or logs |

A host-side MCP config (Claude desktop app or Claude Code spawning
`node .../apps/mcp/dist/index.js`) therefore gets this `env` block:

```json
"env": {
  "DATABASE_URL": "postgres://synapse:synapse@127.0.0.1:54322/synapse_dev",
  "SYNAPSE_API_TOKEN": "synapse_paste_the_token_here",
  "SYNC_INTERNAL_URL": "http://127.0.0.1:1235",
  "SYNC_INTERNAL_SECRET": "<copy from .devcontainer/docker-compose.yml>"
}
```

Restart the MCP client afterwards — env changes only apply when it respawns the
server process.

### How port 1235 reaches the host

`apps/sync` starts the internal API on container port `1235` whenever its own
`SYNC_INTERNAL_SECRET` is set (the dev compose file sets it for the `dev`
service). The compose file maps that port to the host as `127.0.0.1:1235:1235`
— **loopback-only by design**: ADR-0011 requires that the endpoint is never
reachable from other machines. Don't widen the mapping to `0.0.0.0` or put it
behind a proxy.

Troubleshooting, in dependency order:

1. **Tools report "not configured"** — the MCP server process is missing one of
   the two env vars. Fix the client's MCP config (for the repo-root `.mcp.json`,
   just rerun `node apps/mcp/scripts/setup-local-mcp.mjs`) and restart the
   client.
2. **Connection refused on `127.0.0.1:1235`** — the running container predates
   the port mapping (mappings only apply at container creation). Recreate it
   with `docker compose -f .devcontainer/docker-compose.yml up -d dev` (or
   **Rebuild Container** in VS Code), then start the dev stack again
   (`pnpm dev` inside the container).
3. **Probe without touching any secret** —
   `curl -i http://127.0.0.1:1235/` should return `404 {"error":"not found"}`;
   that proves the mapping and the listener. A `401 {"error":"unauthorized"}`
   on a real `POST /internal/doc/write` means the secret in your MCP config
   doesn't match the one in the compose file.

## Security model

The server fails closed:

- Refuses to start if `SYNAPSE_API_TOKEN` is missing.
- Refuses to start if the token is unknown / revoked / expired (resolved against the `api_token` table on boot), and says which.
- Re-checks the token while running (at most once a minute on stdio, every request over HTTP), so a revoke or an expiry takes effect without restarting the client.
- Every tool dispatch checks that the target row belongs to the token's workspace before reading or mutating.
- Plaintext tokens are never logged. Only the SHA-256 hash and the trailing 8 chars (`suffix`) are persisted.
- Stdout is reserved for the MCP JSON-RPC channel; diagnostics go to stderr.

See [docs/security.md](../../docs/security.md) for the full model.

## Local development

```bash
# from the workspace root (inside the dev container):
DATABASE_URL=postgres://synapse:synapse@postgres:5432/synapse_dev \
SYNAPSE_API_TOKEN=synapse_xxxx \
  pnpm --filter @synapse/mcp dev
```

`dev` runs `tsx watch src/index.ts`. Since stdin is the MCP channel, the easiest way to poke at it interactively is from cc itself — but running the server alone is useful for catching boot-time errors.
