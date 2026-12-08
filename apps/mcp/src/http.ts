/**
 * SYNAPSE MCP server — Streamable HTTP entry (ADR-0015).
 *
 * For clients that cannot spawn a local process or reach the host over SSH
 * (e.g. a hosted agent). One long-lived process; every request carries its own
 * `Authorization: Bearer <workspace API token>`.
 *
 *   POST /mcp[?profile=pm,docs]   JSON-RPC, answered as JSON
 *   GET  /healthz                 liveness (not proxied publicly)
 *
 * Differences from the stdio entry, all on the cautious side:
 *   - tokens without an expiry are refused,
 *   - destructive tools go through preview → confirm,
 *   - the image tools' local `path` variant is disabled,
 *   - per-token rate limits apply.
 */
import { createServer } from 'node:http';

import { resolveApiToken } from './auth.js';
import { ConfirmStore } from './confirm.js';
import { buildToolContext } from './context.js';
import { createDb } from './db.js';
import { loadHttpEnv } from './env.js';
import { createHttpHandler } from './http-handler.js';
import { createSynapseServer, SERVICE_NAME } from './server.js';

function main(): void {
  const env = loadHttpEnv();
  const db = createDb(env.databaseUrl);
  // One store for the process: a preview and its confirmation arrive as two
  // separate requests, each with its own short-lived server.
  const confirm = env.confirmDestructive ? new ConfirmStore() : undefined;

  const handle = createHttpHandler({
    env,
    authenticate: (plaintext) => resolveApiToken(db, plaintext),
    createServer: (token, profile) =>
      createSynapseServer({
        db,
        token,
        ctx: buildToolContext(db, env, token, { allowLocalPath: false }),
        transport: 'http',
        profile,
        ...(confirm ? { confirm } : {}),
      }),
    log: (line) => console.error(`[${SERVICE_NAME}] ${line}`),
  });

  const httpServer = createServer((req, res) => {
    void handle(req, res);
  });
  httpServer.listen(env.port, env.host, () => {
    console.error(
      `[${SERVICE_NAME}] http ready on ${env.host}:${env.port} (confirm ${confirm ? 'on' : 'off'}, require-expiry ${env.requireExpiry ? 'on' : 'off'})`,
    );
  });

  const shutdown = (): void => {
    httpServer.close(() => process.exit(0));
    // Don't hang on a stuck connection.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

try {
  main();
} catch (err) {
  console.error(`[${SERVICE_NAME}] fatal:`, err);
  process.exit(1);
}
