/**
 * Test doubles shared by the MCP server tests. Not shipped behaviour.
 */
import type { ServiceCaller } from '@synapse/api/server';

import type { ResolvedToken } from './auth.js';
import type { Database } from './db.js';

/**
 * A database stand-in: every query-builder method chains, and awaiting the
 * chain yields the next queued result set (or `[]` once the queue is empty).
 * `calls` records each method name so a test can assert what was touched.
 */
export function fakeDb(queue: unknown[][] = []): { db: Database; calls: string[] } {
  const calls: string[] = [];
  const proxy: unknown = new Proxy(function chain() {}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (rows: unknown[]) => void) => resolve(queue.shift() ?? []);
      }
      return (...args: unknown[]) => {
        calls.push(String(prop));
        if (prop === 'transaction' && typeof args[0] === 'function') {
          return (args[0] as (tx: unknown) => unknown)(proxy);
        }
        return proxy;
      };
    },
  });
  return { db: proxy as Database, calls };
}

/** A tRPC caller stand-in: any procedure at any depth resolves to `result`. */
export function fakeCaller(result: unknown = { ok: true }): ServiceCaller {
  const proxy: unknown = new Proxy(function procedure() {}, {
    get: () => proxy,
    apply: () => Promise.resolve(result),
  });
  return proxy as ServiceCaller;
}

export function fakeToken(overrides: Partial<ResolvedToken> = {}): ResolvedToken {
  return {
    tokenId: 'tok_1',
    workspaceId: 'ws_1',
    userId: 'user_1',
    scopes: ['admin'],
    label: 'test',
    suffix: 'abcd2345',
    expiresAt: new Date(Date.now() + 30 * 86_400_000),
    ...overrides,
  };
}
