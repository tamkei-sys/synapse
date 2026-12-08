/**
 * SYNAPSE MCP server — stdio entry.
 *
 * cc spawns this binary, hands us a workspace-scoped API token via
 * `SYNAPSE_API_TOKEN`, and talks JSON-RPC over stdin/stdout. We
 * never accept input from anywhere else. (The Streamable HTTP entry for
 * clients without a local process lives in `http.ts`.)
 *
 * Boot sequence:
 *   1. Read env (DATABASE_URL + SYNAPSE_API_TOKEN).
 *   2. Resolve the token to a (workspace, user). Refuse to start
 *      otherwise — failing closed is the only safe default.
 *   3. Build the shared server (`server.ts`) and connect the stdio transport.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { explainTokenFailure, resolveApiToken, revalidateToken } from './auth.js';
import { ConfirmStore } from './confirm.js';
import { buildToolContext } from './context.js';
import { createDb } from './db.js';
import { loadEnv } from './env.js';
import { createSynapseServer, parseProfile, SERVICE_NAME } from './server.js';

/** How long a successful token re-check is trusted before asking the DB again. */
const REVALIDATE_TTL_MS = 60_000;

async function main(): Promise<void> {
  const env = loadEnv();
  const db = createDb(env.databaseUrl);

  const profile = parseProfile(env.profile);
  if (!profile.ok) {
    console.error(`[${SERVICE_NAME}] SYNAPSE_MCP_PROFILE: ${profile.message}`);
    process.exit(1);
  }

  const token = await resolveApiToken(db, env.apiToken);
  if (!token) {
    // Print to stderr; stdout is reserved for the MCP JSON-RPC channel.
    const why = await explainTokenFailure(db, env.apiToken);
    const reason =
      why === 'expired'
        ? 'has expired — issue a new one'
        : why === 'revoked'
          ? 'was revoked — issue a new one'
          : 'is not a known token for this database';
    console.error(`[${SERVICE_NAME}] SYNAPSE_API_TOKEN ${reason}`);
    process.exit(1);
  }

  // A stdio server lives as long as its client; re-check the token so a
  // revoke or expiry takes effect without a restart.
  let checkedAt = Date.now();
  const revalidate = async (): Promise<boolean> => {
    if (Date.now() - checkedAt < REVALIDATE_TTL_MS) return true;
    const live = await revalidateToken(db, token.tokenId);
    if (live) checkedAt = Date.now();
    return live !== null;
  };

  const server = createSynapseServer({
    db,
    token,
    // The user launched this process themselves, so a local `path` is theirs.
    ctx: buildToolContext(db, env, token, { allowLocalPath: true }),
    transport: 'stdio',
    profile: profile.profile,
    revalidate,
    ...(env.confirmDestructive ? { confirm: new ConfirmStore() } : {}),
  });

  await server.connect(new StdioServerTransport());
  const expiry = token.expiresAt ? `, token expires ${token.expiresAt.toISOString().slice(0, 10)}` : '';
  console.error(
    `[${SERVICE_NAME}] ready (workspace ${token.workspaceId}, profile ${profile.profile.join(',')}${expiry})`,
  );
}

main().catch((err) => {
  console.error(`[${SERVICE_NAME}] fatal:`, err);
  process.exit(1);
});
