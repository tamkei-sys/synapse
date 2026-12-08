/**
 * Resolve a plaintext API token to a workspace + user.
 *
 * Returns null when the token is unknown, revoked, or expired. The hash
 * comparison is uniqueness-indexed in Postgres (`api_token_hash_uidx`)
 * so the lookup is O(1) and constant-ish-time at the DB layer.
 *
 * On successful match we bump `last_used_at` fire-and-forget so the
 * settings UI can show recently-used tokens — failures of that update
 * are non-fatal.
 */
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';

import { type Database, schema } from './db.js';

const encoder = new TextEncoder();

export type ResolvedToken = {
  tokenId: string;
  workspaceId: string;
  userId: string;
  scopes: string[];
  /** Human label from the settings UI / issue script (e.g. "vps-claude-code"). */
  label: string;
  /** Last 8 chars of the plaintext — safe to show. */
  suffix: string;
  /** null = the token never expires. */
  expiresAt: Date | null;
};

const TOKEN_COLUMNS = {
  id: schema.apiToken.id,
  workspaceId: schema.apiToken.workspaceId,
  userId: schema.apiToken.userId,
  scopes: schema.apiToken.scopes,
  label: schema.apiToken.label,
  suffix: schema.apiToken.suffix,
  expiresAt: schema.apiToken.expiresAt,
} as const;

type TokenRow = {
  id: string;
  workspaceId: string;
  userId: string;
  scopes: string[] | null;
  label: string;
  suffix: string;
  expiresAt: Date | null;
};

function toResolved(row: TokenRow): ResolvedToken {
  return {
    tokenId: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    scopes: row.scopes ?? [],
    label: row.label,
    suffix: row.suffix,
    expiresAt: row.expiresAt,
  };
}

/** A token is live when it is neither revoked nor past its expiry. */
function liveToken() {
  return and(
    isNull(schema.apiToken.revokedAt),
    or(isNull(schema.apiToken.expiresAt), gt(schema.apiToken.expiresAt, new Date())),
  );
}

export async function resolveApiToken(
  db: Database,
  plaintext: string,
): Promise<ResolvedToken | null> {
  const hashHex = await sha256Hex(plaintext);
  const [row] = await db
    .select(TOKEN_COLUMNS)
    .from(schema.apiToken)
    .where(and(eq(schema.apiToken.tokenHash, hashHex), liveToken()))
    .limit(1);

  if (!row) return null;

  // Best-effort timestamp; failures don't compromise auth.
  void db
    .update(schema.apiToken)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.apiToken.id, row.id))
    .execute()
    .catch(() => undefined);

  return toResolved(row);
}

/**
 * Re-check an already-resolved token by id. A stdio server lives as long as
 * its client, so without this a revoked or expired token would keep working
 * until the process exits. Returns null once the token is no longer live.
 */
export async function revalidateToken(
  db: Database,
  tokenId: string,
): Promise<ResolvedToken | null> {
  const [row] = await db
    .select(TOKEN_COLUMNS)
    .from(schema.apiToken)
    .where(and(eq(schema.apiToken.id, tokenId), liveToken()))
    .limit(1);
  return row ? toResolved(row) : null;
}

export type TokenFailure = 'unknown' | 'revoked' | 'expired';

/**
 * Why a plaintext token failed to resolve — used only to print an actionable
 * message. Never distinguishes "unknown" from "wrong" for a caller over the
 * network; the HTTP entry answers 401 for all three.
 */
export async function explainTokenFailure(db: Database, plaintext: string): Promise<TokenFailure> {
  const hashHex = await sha256Hex(plaintext);
  const [row] = await db
    .select({ revokedAt: schema.apiToken.revokedAt, expiresAt: schema.apiToken.expiresAt })
    .from(schema.apiToken)
    .where(eq(schema.apiToken.tokenHash, hashHex))
    .limit(1);
  if (!row) return 'unknown';
  if (row.revokedAt) return 'revoked';
  return 'expired';
}

/**
 * トークンが要求 scope を満たすか判定。
 *
 *   - admin は何でも通る
 *   - 個別 scope は配列で渡された 1 つ以上にマッチすれば OK
 *
 * 互換性ノート：将来 scope の語彙が増えても unknown scope は単に弾く
 * 方針なので、ここの実装は変えない。
 */
export function hasScope(
  token: Pick<ResolvedToken, 'scopes'>,
  required: string | string[],
): boolean {
  if (token.scopes.includes('admin')) return true;
  const need = Array.isArray(required) ? required : [required];
  return need.some((s) => token.scopes.includes(s));
}

async function sha256Hex(plaintext: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(plaintext));
  return hex(new Uint8Array(buf));
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

// `sql` import keeps eslint happy when this file is consumed by tests
// that mock the query builder. No-op at runtime.
const _keepSql = sql;
void _keepSql;
