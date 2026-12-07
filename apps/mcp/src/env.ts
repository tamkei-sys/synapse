/**
 * Runtime configuration for the MCP server.
 *
 * cc spawns this process and passes credentials via env vars. We
 * intentionally do NOT read from filesystem secrets — that crosses the
 * sandbox boundary CLAUDE.md §6 forbids.
 */
export type McpEnv = {
  databaseUrl: string;
  apiToken: string;
  /**
   * Optional Typesense coordinates. When present, pages created/edited through
   * MCP tools are indexed for search (the API's `indexAfterWrite` no-ops when
   * unset), so MCP-created content stays discoverable. cc may not provide them.
   */
  typesenseUrl?: string;
  typesenseApiKey?: string;
  /**
   * Base URL + shared secret for the sync server's internal doc-write API
   * (ADR-0011). Both required to enable the body-editing tools
   * (synapse_append_doc / synapse_set_doc); absent → those tools error clearly.
   */
  syncInternalUrl?: string;
  syncInternalSecret?: string;
  /** Tool profile spec (`full`, or groups like `pm,docs`). See server.ts. */
  profile?: string;
  /** Route destructive tools through the preview → confirm flow. */
  confirmDestructive: boolean;
};

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.length === 0) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function shared(): Omit<McpEnv, 'apiToken' | 'profile' | 'confirmDestructive'> {
  return {
    databaseUrl: required('DATABASE_URL'),
    typesenseUrl: optional('TYPESENSE_URL'),
    typesenseApiKey: optional('TYPESENSE_API_KEY'),
    syncInternalUrl: optional('SYNC_INTERNAL_URL'),
    syncInternalSecret: optional('SYNC_INTERNAL_SECRET'),
  };
}

/** `1` / `true` / `on` / `yes` → true; `0` / `false` / `off` / `no` → false. */
function flag(name: string, fallback: boolean): boolean {
  const value = optional(name)?.toLowerCase();
  if (value === undefined) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  throw new Error(`Invalid boolean for ${name}: "${value}"`);
}

function positiveInt(name: string, fallback: number): number {
  const value = optional(name);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid positive integer for ${name}`);
  return n;
}

/** Environment for the stdio entry (`index.ts`). */
export function loadEnv(): McpEnv {
  return {
    ...shared(),
    apiToken: required('SYNAPSE_API_TOKEN'),
    profile: optional('SYNAPSE_MCP_PROFILE'),
    // A local client (Claude Code) confirms destructive calls itself from the
    // destructiveHint annotation, so the server-side flow is opt-in on stdio.
    confirmDestructive: flag('SYNAPSE_MCP_CONFIRM', false),
  };
}

export type McpHttpEnv = Omit<McpEnv, 'apiToken' | 'profile'> & {
  port: number;
  host: string;
  /** Browser origins allowed to call the endpoint. Empty = no browser may. */
  allowedOrigins: string[];
  /** Refuse tokens that never expire (ADR-0015). */
  requireExpiry: boolean;
  maxBodyBytes: number;
  /** Per-token ceilings per minute (security.md §4). */
  requestsPerMinute: number;
  writesPerMinute: number;
  /**
   * Reverse proxies between the internet and this process (each appends one
   * X-Forwarded-For entry). 2 = Caddy → nginx, the compose.https.yml layout.
   */
  trustedProxyHops: number;
};

/** Environment for the Streamable HTTP entry (`http.ts`). */
export function loadHttpEnv(): McpHttpEnv {
  return {
    ...shared(),
    port: positiveInt('MCP_HTTP_PORT', 8792),
    // Loopback unless told otherwise: the proxy in front is the only caller.
    host: optional('MCP_HTTP_HOST') ?? '127.0.0.1',
    allowedOrigins: (optional('MCP_ALLOWED_ORIGINS') ?? '')
      .split(',')
      .map((o) => o.trim().toLowerCase())
      .filter((o) => o.length > 0),
    requireExpiry: flag('MCP_HTTP_REQUIRE_EXPIRY', true),
    confirmDestructive: flag('MCP_HTTP_CONFIRM', true),
    maxBodyBytes: positiveInt('MCP_HTTP_MAX_BODY_BYTES', 12 * 1024 * 1024),
    requestsPerMinute: positiveInt('MCP_HTTP_REQUESTS_PER_MINUTE', 60),
    writesPerMinute: positiveInt('MCP_HTTP_WRITES_PER_MINUTE', 10),
    trustedProxyHops: positiveInt('MCP_TRUSTED_PROXY_HOPS', 2),
  };
}
