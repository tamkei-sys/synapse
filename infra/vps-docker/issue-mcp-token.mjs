/**
 * Issue (or rotate) the MCP API token — Docker-tenant flavour (ADR-0014).
 *
 * Runs INSIDE the sync container, driven by issue-mcp-token.sh on the host:
 *
 *   docker exec synapse-sync-1 node /app/infra/vps-docker/issue-mcp-token.mjs <workspace-slug>
 *
 * Token mechanics are identical to infra/vps/issue-mcp-token.mjs: 20 random
 * bytes → lowercase base32 with the `synapse_` prefix; the DB stores only the
 * SHA-256 hex hash + the last-8 suffix. Tokens with the same label are revoked
 * first, so re-running rotates cleanly.
 *
 * Output contract: stdout is EXACTLY one `SYNAPSE_API_TOKEN=<plaintext>` line
 * (the wrapper redirects it into mcp.env, 0600); everything human-readable
 * goes to stderr and shows only the suffix.
 */
import { randomUUID, webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire('/app/apps/api/package.json');
const pg = require('pg');

const slug = process.argv[2];
if (!slug) {
  console.error('usage: issue-mcp-token.mjs <workspace-slug>');
  process.exit(1);
}
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set — run this inside the sync container');
  process.exit(1);
}

const PREFIX = 'synapse_';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function genToken() {
  const bytes = webcrypto.getRandomValues(new Uint8Array(20));
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return PREFIX + out;
}
async function sha256Hex(s) {
  const buf = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const LABEL = 'vps-claude-code';

const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();
let plaintext;
try {
  const { rows } = await client.query(
    `select w.id as workspace_id, m.user_id from workspace w
     join workspace_member m on m.workspace_id = w.id and m.role = 'owner'
     where w.slug = $1`,
    [slug],
  );
  if (rows.length !== 1) {
    console.error(`expected exactly 1 owner for slug "${slug}", got ${rows.length}`);
    process.exit(1);
  }

  plaintext = genToken();
  const hash = await sha256Hex(plaintext);
  await client.query('begin');
  await client.query(
    `update api_token set revoked_at = now() where label = $1 and revoked_at is null`,
    [LABEL],
  );
  await client.query(
    `insert into api_token (id, workspace_id, user_id, token_hash, suffix, label, scopes, created_at)
     values ($1,$2,$3,$4,$5,$6,$7, now())`,
    [randomUUID(), rows[0].workspace_id, rows[0].user_id, hash, plaintext.slice(-8), LABEL, [
      'read',
      'write',
    ]],
  );
  await client.query('commit');
} finally {
  await client.end();
}

process.stdout.write(`SYNAPSE_API_TOKEN=${plaintext}\n`);
console.error(`issued MCP token …${plaintext.slice(-8)} (label ${LABEL}, workspace ${slug})`);
