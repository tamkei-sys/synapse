/**
 * Issue (or rotate) an MCP API token — Docker-tenant flavour (ADR-0014).
 *
 * Runs INSIDE the sync container, driven by issue-mcp-token.sh on the host:
 *
 *   docker exec synapse-sync-1 node /app/infra/vps-docker/issue-mcp-token.mjs \
 *     <workspace-slug> [--label <name>] [--ttl-days <n>|none] [--scopes <a,b,...>]
 *
 *   --label     which client the token is for (default: vps-claude-code).
 *               One live token per (workspace, label): re-running with the same
 *               label rotates it and leaves every other label alone.
 *   --ttl-days  lifetime in days (default 90, per docs/security.md §4), or
 *               `none` for a token that never expires. The HTTP endpoint
 *               refuses non-expiring tokens (ADR-0015).
 *   --scopes    comma-separated scopes (default: read,write).
 *
 * Token mechanics are identical to infra/vps/issue-mcp-token.mjs: 20 random
 * bytes → lowercase base32 with the `synapse_` prefix; the DB stores only the
 * SHA-256 hex hash + the last-8 suffix.
 *
 * Output contract: stdout is EXACTLY one `SYNAPSE_API_TOKEN=<plaintext>` line
 * (the wrapper redirects it into a 0600 env file); everything human-readable
 * goes to stderr and shows only the suffix.
 */
import { randomUUID, webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire('/app/apps/api/package.json');
const pg = require('pg');

const USAGE =
  'usage: issue-mcp-token.mjs <workspace-slug> [--label <name>] [--ttl-days <n>|none] [--scopes <a,b,...>]';
const KNOWN_SCOPES = [
  'read',
  'write',
  'write_pbi',
  'write_comment',
  'write_page',
  'write_favorite',
  'write_db',
  'write_chat',
  'write_inbox',
  'write_member',
  'write_ai',
  'write_cc',
  'admin',
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Parse `<slug> [--flag value | --flag=value]...`. */
function parseArgs(argv) {
  const opts = { label: 'vps-claude-code', ttlDays: 90, scopes: ['read', 'write'] };
  let slug;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (slug !== undefined) fail(USAGE);
      slug = arg;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[(i += 1)] : arg.slice(eq + 1);
    if (value === undefined || value === '') fail(`${name} needs a value\n${USAGE}`);
    if (name === '--label') {
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(value)) {
        fail('--label must be 1-40 chars of a-z, 0-9 and "-"');
      }
      opts.label = value;
    } else if (name === '--ttl-days') {
      if (value === 'none') {
        opts.ttlDays = null;
      } else {
        const days = Number(value);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          fail('--ttl-days must be an integer from 1 to 365, or "none"');
        }
        opts.ttlDays = days;
      }
    } else if (name === '--scopes') {
      const scopes = [...new Set(value.split(',').map((s) => s.trim()).filter(Boolean))].sort();
      const unknown = scopes.filter((s) => !KNOWN_SCOPES.includes(s));
      if (scopes.length === 0 || unknown.length > 0) {
        fail(`--scopes must be a comma-separated subset of: ${KNOWN_SCOPES.join(', ')}`);
      }
      opts.scopes = scopes;
    } else {
      fail(`unknown option ${name}\n${USAGE}`);
    }
  }
  if (!slug) fail(USAGE);
  return { slug, ...opts };
}

const { slug, label: LABEL, ttlDays, scopes } = parseArgs(process.argv.slice(2));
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

const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();
let plaintext;
let expiresAt;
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
  expiresAt = ttlDays === null ? null : new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  await client.query('begin');
  // Rotation is scoped to this workspace AND label, so issuing a token for one
  // client never revokes another client's.
  await client.query(
    `update api_token set revoked_at = now()
     where workspace_id = $1 and label = $2 and revoked_at is null`,
    [rows[0].workspace_id, LABEL],
  );
  await client.query(
    `insert into api_token (id, workspace_id, user_id, token_hash, suffix, label, scopes, created_at, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7, now(), $8)`,
    [
      randomUUID(),
      rows[0].workspace_id,
      rows[0].user_id,
      hash,
      plaintext.slice(-8),
      LABEL,
      scopes,
      expiresAt,
    ],
  );
  await client.query('commit');
} finally {
  await client.end();
}

process.stdout.write(`SYNAPSE_API_TOKEN=${plaintext}\n`);
console.error(
  `issued MCP token …${plaintext.slice(-8)} (label ${LABEL}, workspace ${slug}, scopes ${scopes.join(',')}, ${
    expiresAt ? `expires ${expiresAt.toISOString().slice(0, 10)}` : 'never expires'
  })`,
);
