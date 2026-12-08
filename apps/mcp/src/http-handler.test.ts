import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { ConfirmStore } from './confirm.js';
import {
  bearerToken,
  classifyMessages,
  createHttpHandler,
  type HttpHandlerDeps,
} from './http-handler.js';
import { createSynapseServer } from './server.js';
import { fakeCaller, fakeDb, fakeToken } from './test-helpers.js';

const GOOD = 'synapse_goodtoken';
const servers: HttpServer[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

async function start(
  overrides: Partial<HttpHandlerDeps['env']> = {},
  token = fakeToken(),
  authenticate?: HttpHandlerDeps['authenticate'],
) {
  const { db } = fakeDb();
  const confirm = new ConfirmStore();
  const handle = createHttpHandler({
    env: {
      allowedOrigins: [],
      requireExpiry: true,
      maxBodyBytes: 1024 * 1024,
      requestsPerMinute: 60,
      writesPerMinute: 10,
      trustedProxyHops: 2,
      ...overrides,
    },
    authenticate: authenticate ?? (async (plaintext) => (plaintext === GOOD ? token : null)),
    createServer: (t, profile) =>
      createSynapseServer({
        db,
        token: t,
        ctx: { db, workspaceId: t.workspaceId, userId: t.userId, caller: fakeCaller() },
        transport: 'http',
        profile,
        confirm,
      }),
  });
  const server = createServer((req, res) => void handle(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function rpc(base: string, body: unknown, init: { token?: string | null; headers?: Record<string, string>; path?: string } = {}) {
  const token = init.token === undefined ? GOOD : init.token;
  return fetch(`${base}${init.path ?? '/mcp'}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

describe('helpers', () => {
  it('bearerToken extracts only a well-formed Bearer credential', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer   abc  ')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });

  it('classifyMessages counts replies owed and write-tool calls', () => {
    expect(classifyMessages(LIST)).toEqual({ requests: 1, writes: 0 });
    expect(classifyMessages({ jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({
      requests: 0,
      writes: 0,
    });
    expect(
      classifyMessages([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'synapse_create_pbi' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'synapse_list_pbis' } },
      ]),
    ).toEqual({ requests: 2, writes: 1 });
    expect(classifyMessages('nonsense')).toEqual({ requests: 0, writes: 0 });
  });
});

describe('HTTP endpoint', () => {
  it('answers the health probe without credentials', async () => {
    const base = await start();
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('serves nothing outside /mcp', async () => {
    const base = await start();
    expect((await rpc(base, LIST, { path: '/other' })).status).toBe(404);
  });

  it('rejects a missing or wrong token with 401', async () => {
    const base = await start();
    const none = await rpc(base, LIST, { token: null });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
    expect((await rpc(base, LIST, { token: 'synapse_wrong' })).status).toBe(401);
  });

  it('rejects browser origins that are not allow-listed', async () => {
    const base = await start({ allowedOrigins: ['https://ok.example'] });
    expect((await rpc(base, LIST, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await rpc(base, LIST, { headers: { Origin: 'https://ok.example' } })).status).toBe(200);
  });

  it('only accepts POST on the endpoint', async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${GOOD}` } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  it('refuses a token that never expires unless the policy is relaxed', async () => {
    const forever = fakeToken({ expiresAt: null });
    expect((await rpc(await start({}, forever), LIST)).status).toBe(403);
    expect((await rpc(await start({ requireExpiry: false }, forever), LIST)).status).toBe(200);
  });

  it('rejects an unknown profile and malformed or oversized bodies', async () => {
    const base = await start({ maxBodyBytes: 200 });
    expect((await rpc(base, LIST, { path: '/mcp?profile=nope' })).status).toBe(400);
    expect((await rpc(base, '{not json')).status).toBe(400);
    expect((await rpc(base, { ...LIST, pad: 'x'.repeat(500) })).status).toBe(413);
  });

  it('lists tools as JSON, filtered by profile and hardened for HTTP', async () => {
    const base = await start();
    const res = await rpc(base, LIST, { path: '/mcp?profile=docs' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> };
    };
    const tools = body.result.tools;
    const names = tools.map((t) => t.name);
    expect(names).toContain('synapse_list_pages');
    expect(names).not.toContain('synapse_create_sprint');
    const upload = tools.find((t) => t.name === 'synapse_upload_image');
    expect(upload?.inputSchema.properties).not.toHaveProperty('path');
    const trash = tools.find((t) => t.name === 'synapse_trash_page');
    expect(trash?.inputSchema.properties).toHaveProperty('confirm');
  });

  it('refuses the local path variant over HTTP', async () => {
    const base = await start();
    const res = await rpc(base, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'synapse_upload_image', arguments: { path: '/proc/self/environ' } },
    });
    const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain('only available to a local stdio server');
  });

  it('keeps a confirmation alive across two separate requests', async () => {
    const base = await start();
    const call = (args: Record<string, unknown>) =>
      rpc(base, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'synapse_delete_reminder', arguments: args },
      }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } });

    const first = await call({ reminderId: 'r1' });
    const preview = JSON.parse(first.result.content[0]?.text ?? '{}') as { confirmToken: string };
    expect(preview.confirmToken).toMatch(/^ct_/);
    const second = await call({ reminderId: 'r1', confirm: preview.confirmToken });
    expect(second.result.isError).toBeFalsy();
    expect(second.result.content[0]?.text).not.toContain('confirmationRequired');
  });

  it('rate-limits per token and says when to retry', async () => {
    const base = await start({ requestsPerMinute: 2 });
    expect((await rpc(base, LIST)).status).toBe(200);
    expect((await rpc(base, LIST)).status).toBe(200);
    const limited = await rpc(base, LIST);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('limits writes separately from reads', async () => {
    const base = await start({ writesPerMinute: 1 });
    const write = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'synapse_mark_all_notifications_read', arguments: {} },
    };
    expect((await rpc(base, write)).status).toBe(200);
    expect((await rpc(base, write)).status).toBe(429);
    expect((await rpc(base, LIST)).status).toBe(200);
  });

  it('throttles repeated authentication failures from one address', async () => {
    const base = await start();
    for (let i = 0; i < 20; i += 1) {
      expect((await rpc(base, LIST, { token: 'synapse_wrong' })).status).toBe(401);
    }
    expect((await rpc(base, LIST, { token: 'synapse_wrong' })).status).toBe(429);
  });

  it('answers 503 and keeps serving when authentication itself fails', async () => {
    let fail = true;
    const base = await start({}, fakeToken(), async () => {
      if (fail) throw new Error('database unavailable');
      return fakeToken();
    });
    const down = await rpc(base, LIST);
    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).toBe('5');
    // The failure is not counted as a bad credential, and the process is still up.
    fail = false;
    expect((await rpc(base, LIST)).status).toBe(200);
  });
});
