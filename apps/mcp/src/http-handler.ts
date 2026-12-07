/**
 * Streamable HTTP request handling for the SYNAPSE MCP server (ADR-0015).
 *
 * Stateless: every POST is authenticated on its own, gets a fresh server bound
 * to that token, and is answered with plain JSON. There is no session to steal
 * and nothing to keep in sync across restarts.
 *
 * Order of checks, cheapest and least revealing first:
 *   path → Origin → method → auth-failure throttle → Bearer token → expiry
 *   policy → profile → body → rate limit → MCP.
 *
 * Kept free of process-level side effects so it can be driven from tests;
 * `http.ts` wires it to the real database and listens.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { ResolvedToken } from './auth.js';
import type { McpHttpEnv } from './env.js';
import { RateLimiter, type RateVerdict } from './rate-limit.js';
import { isWriteTool, parseProfile } from './server.js';

export type HttpHandlerDeps = {
  env: Pick<
    McpHttpEnv,
    | 'allowedOrigins'
    | 'requireExpiry'
    | 'maxBodyBytes'
    | 'requestsPerMinute'
    | 'writesPerMinute'
    | 'trustedProxyHops'
  >;
  /** Resolve a plaintext Bearer token; null when unknown, revoked or expired. */
  authenticate: (plaintext: string) => Promise<ResolvedToken | null>;
  /** Build the MCP server for one authenticated request. */
  createServer: (token: ResolvedToken, profile: string[]) => Server;
  /** Diagnostics sink (stderr in production). Never receives a token. */
  log?: (line: string) => void;
};

const MCP_PATHS = new Set(['/mcp', '/mcp/']);
/** Failed authentications allowed per client address per minute. */
const AUTH_FAILURES_PER_MINUTE = 20;

export function createHttpHandler(
  deps: HttpHandlerDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const requests = new RateLimiter(deps.env.requestsPerMinute);
  const writes = new RateLimiter(deps.env.writesPerMinute);
  const authFailures = new RateLimiter(AUTH_FAILURES_PER_MINUTE);
  const log = deps.log ?? (() => undefined);

  // Nothing may escape as a rejected promise: an unhandled rejection would take
  // the whole process down, so one failed request (say, the database blinking
  // during authentication) must end as a 5xx for that request only.
  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      log(`error ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        reject(res, 503, 'Service temporarily unavailable', { 'Retry-After': '5' });
      } else {
        res.end();
      }
    }
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mcp.invalid');

    if (url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (!MCP_PATHS.has(url.pathname)) {
      reject(res, 404, 'Not found');
      return;
    }

    // A browser always sends Origin on a cross-site POST; a native MCP client
    // sends none. Refusing unlisted origins stops a web page from driving the
    // endpoint with a token it tricked a user's browser into holding.
    const origin = header(req, 'origin');
    if (origin && !deps.env.allowedOrigins.includes(origin.toLowerCase())) {
      log(`reject 403 origin ${origin}`);
      reject(res, 403, 'Origin not allowed');
      return;
    }

    if (req.method !== 'POST') {
      // Stateless server: no GET stream to open, no session to DELETE.
      reject(res, 405, 'Method not allowed — POST JSON-RPC to this endpoint', { Allow: 'POST' });
      return;
    }

    const client = clientAddress(req, deps.env.trustedProxyHops);
    if (authFailures.exhausted(client)) {
      reject(res, 429, 'Too many failed authentication attempts', { 'Retry-After': '60' });
      return;
    }

    const plaintext = bearerToken(header(req, 'authorization'));
    const token = plaintext ? await deps.authenticate(plaintext) : null;
    if (!token) {
      authFailures.take(client);
      log(`reject 401 from ${client}`);
      // Same answer for missing, unknown, revoked and expired tokens.
      reject(res, 401, 'Missing or invalid API token', { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    if (deps.env.requireExpiry && token.expiresAt === null) {
      log(`reject 403 no-expiry token …${token.suffix}`);
      reject(
        res,
        403,
        'This token never expires; the HTTP endpoint only accepts tokens with an expiry. Issue one with a TTL.',
      );
      return;
    }

    const profile = parseProfile(url.searchParams.get('profile'));
    if (!profile.ok) {
      reject(res, 400, profile.message);
      return;
    }

    const body = await readJsonBody(req, deps.env.maxBodyBytes);
    if (!body.ok) {
      reject(res, body.status, body.message);
      return;
    }

    const cost = classifyMessages(body.value);
    const verdict = takeBoth(requests, writes, token.tokenId, cost);
    if (!verdict.ok) {
      log(`reject 429 token …${token.suffix}`);
      reject(res, 429, 'Rate limit exceeded for this token', {
        'Retry-After': String(verdict.retryAfterSec),
      });
      return;
    }

    const server = deps.createServer(token, profile.profile);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body.value);
  }
}

// ---- helpers (exported for tests) -------------------------------------------

/** Extract the token from `Authorization: Bearer <token>`. */
export function bearerToken(value: string | undefined): string | null {
  if (!value) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(value);
  return m?.[1] ?? null;
}

/**
 * How much of each budget a JSON-RPC payload spends: one request per message
 * that expects a reply, and one write per call to a write tool.
 */
export function classifyMessages(body: unknown): { requests: number; writes: number } {
  const messages = Array.isArray(body) ? body : [body];
  let requestCount = 0;
  let writeCount = 0;
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue;
    const m = message as { id?: unknown; method?: unknown; params?: { name?: unknown } };
    if (typeof m.method !== 'string' || m.id === undefined) continue;
    requestCount += 1;
    if (m.method === 'tools/call' && typeof m.params?.name === 'string' && isWriteTool(m.params.name)) {
      writeCount += 1;
    }
  }
  return { requests: requestCount, writes: writeCount };
}

/**
 * The caller's address as seen by the outermost trusted proxy. Each proxy
 * appends one X-Forwarded-For entry, so with N trusted hops the real client is
 * the Nth entry from the right; anything further left is client-supplied.
 */
export function clientAddress(req: IncomingMessage, trustedProxyHops: number): string {
  const forwarded = header(req, 'x-forwarded-for');
  const parts = (forwarded ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length > 0) {
    const picked = parts[Math.max(0, parts.length - trustedProxyHops)];
    if (picked) return picked;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function takeBoth(
  requests: RateLimiter,
  writes: RateLimiter,
  key: string,
  cost: { requests: number; writes: number },
): RateVerdict {
  // Refuse an exhausted write budget before spending the request budget on it.
  if (cost.writes > 0 && writes.exhausted(key)) return writes.take(key, cost.writes);
  const r = requests.take(key, cost.requests);
  if (!r.ok) return r;
  return writes.take(key, cost.writes);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: number; message: string };

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<BodyResult> {
  const declared = Number(header(req, 'content-length') ?? '0');
  if (declared > maxBytes) return { ok: false, status: 413, message: 'Request body too large' };

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > maxBytes) return { ok: false, status: 413, message: 'Request body too large' };
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400, message: 'Request body is not valid JSON' };
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text);
}

/** Refuse a request with a JSON-RPC-shaped error body. */
function reject(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, headers);
}
