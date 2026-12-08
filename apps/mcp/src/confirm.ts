/**
 * Server-side confirmation for destructive tools (ADR-0015, security.md §4).
 *
 * A client that cannot be trusted to ask its user before a destructive call —
 * the `destructiveHint` annotation is only a hint — gets a two-step flow
 * instead: the first call returns a preview plus a confirm token, and only a
 * second call carrying that token commits. Tokens are single-use, short-lived
 * and bound to (API token, tool, exact arguments), so a preview for one change
 * can never authorise a different one.
 *
 * State is in-process. That is sufficient for the single-process HTTP server;
 * a restart simply invalidates pending confirmations.
 */
import { createHash, randomBytes } from 'node:crypto';

export const CONFIRM_TTL_MS = 60_000;
const MAX_PENDING = 1_000;

type Pending = {
  tokenId: string;
  tool: string;
  argsHash: string;
  expiresAt: number;
};

export type ConfirmVerdict = 'ok' | 'unknown' | 'expired' | 'mismatch';

export class ConfirmStore {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly ttlMs: number = CONFIRM_TTL_MS) {}

  /** Issue a confirm token for exactly this (API token, tool, args). */
  issue(tokenId: string, tool: string, args: unknown, now: number = Date.now()): string {
    this.sweep(now);
    if (this.pending.size >= MAX_PENDING) {
      // Map iterates in insertion order — drop the oldest pending entry.
      const oldest = this.pending.keys().next();
      if (!oldest.done) this.pending.delete(oldest.value);
    }
    const confirmToken = `ct_${randomBytes(18).toString('base64url')}`;
    this.pending.set(confirmToken, {
      tokenId,
      tool,
      argsHash: hashArgs(args),
      expiresAt: now + this.ttlMs,
    });
    return confirmToken;
  }

  /** Check and burn a confirm token. Any outcome consumes it. */
  consume(
    confirmToken: string,
    tokenId: string,
    tool: string,
    args: unknown,
    now: number = Date.now(),
  ): ConfirmVerdict {
    const entry = this.pending.get(confirmToken);
    if (!entry) return 'unknown';
    this.pending.delete(confirmToken);
    if (entry.expiresAt <= now) return 'expired';
    if (entry.tokenId !== tokenId || entry.tool !== tool || entry.argsHash !== hashArgs(args)) {
      return 'mismatch';
    }
    return 'ok';
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(key);
    }
  }
}

function hashArgs(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

/** JSON with object keys sorted, so key order never changes the hash. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
