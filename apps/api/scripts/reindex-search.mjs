/**
 * Typesense の `blocks` コレクションを DB から作り直す one-shot ヘルパー。
 *
 * 索引は通常「書き込み時に 1 件ずつ upsert」でしか更新されないため、DB を
 * ダンプ／リストアで別ホストへ移した直後は検索結果が空になる。このスクリプトは
 * 生きているブロックを全件読み、アプリ本体と同じ projectBlock / indexBlock で
 * 登録し直す（投影ロジックを二重に持たないため dist を import する）。
 *
 *   pnpm --filter @synapse/api build
 *   DATABASE_URL=... TYPESENSE_URL=... TYPESENSE_API_KEY=... \
 *     node apps/api/scripts/reindex-search.mjs [--dry-run]
 *
 * 読み取りは DB のみ、書き込みは Typesense のみ。upsert なので再実行しても安全。
 */
import pg from 'pg';

import {
  ensureBlocksCollection,
  getTypesenseConfig,
  indexBlock,
} from '../dist/integrations/typesense/client.js';
import { projectBlock } from '../dist/integrations/typesense/extract.js';

const dryRun = process.argv.includes('--dry-run');

const env = {
  DATABASE_URL: process.env.DATABASE_URL,
  TYPESENSE_URL: process.env.TYPESENSE_URL,
  TYPESENSE_API_KEY: process.env.TYPESENSE_API_KEY,
};

if (!env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
if (!dryRun && !getTypesenseConfig(env)) {
  console.error('TYPESENSE_URL and TYPESENSE_API_KEY are required (or pass --dry-run)');
  process.exit(1);
}

const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let indexed = 0;
let skipped = 0;
let failed = 0;
const byType = {};

try {
  await client.query('SET default_transaction_read_only = on');
  const { rows } = await client.query(
    `SELECT id, workspace_id, type, props, updated_at
       FROM block
      WHERE deleted_at IS NULL
        AND type IN ('page', 'pbi', 'sheet')
      ORDER BY updated_at`,
  );

  if (!dryRun) await ensureBlocksCollection(env);

  for (const row of rows) {
    const doc = projectBlock({
      id: row.id,
      workspaceId: row.workspace_id,
      type: row.type,
      props: row.props,
      updatedAt: row.updated_at,
    });
    if (!doc) {
      skipped += 1;
      continue;
    }
    byType[doc.type] = (byType[doc.type] ?? 0) + 1;
    if (dryRun) {
      indexed += 1;
      continue;
    }
    try {
      await indexBlock(env, doc);
      indexed += 1;
    } catch (err) {
      failed += 1;
      console.warn(`[reindex] ${row.id} failed:`, err instanceof Error ? err.message : err);
    }
  }
} finally {
  await client.end();
}

console.log(
  `${dryRun ? '[dry-run] would index' : 'indexed'} ${indexed} docs`,
  JSON.stringify(byType),
  `skipped=${skipped} failed=${failed}`,
);

// indexBlock は upsert の HTTP 失敗を warn するだけで throw しない。登録件数を
// Typesense 側の実数と突き合わせて、黙って落ちた分が無いことを確かめる。
if (!dryRun) {
  const cfg = getTypesenseConfig(env);
  const res = await fetch(`${cfg.url}/collections/blocks`, {
    headers: { 'x-typesense-api-key': cfg.apiKey },
  });
  const numDocuments = res.ok ? (await res.json()).num_documents : null;
  console.log(`typesense blocks.num_documents=${numDocuments ?? `unknown (HTTP ${res.status})`}`);
  if (numDocuments === null || numDocuments < indexed) {
    console.error('[reindex] Typesense holds fewer documents than were sent');
    process.exit(1);
  }
}
if (failed > 0) process.exit(1);
