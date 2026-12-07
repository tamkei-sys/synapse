/**
 * Build the per-actor tool context shared by both transports.
 */
import { createServiceCaller, type Env } from '@synapse/api/server';

import type { ResolvedToken } from './auth.js';
import type { Database } from './db.js';
import type { McpEnv } from './env.js';
import type { ToolContext } from './tools.js';

type ContextEnv = Pick<
  McpEnv,
  'databaseUrl' | 'typesenseUrl' | 'typesenseApiKey' | 'syncInternalUrl' | 'syncInternalSecret'
>;

export function buildToolContext(
  db: Database,
  env: ContextEnv,
  token: ResolvedToken,
  opts: { allowLocalPath: boolean },
): Omit<ToolContext, 'session'> {
  // In-process tRPC caller bound to the resolved actor. Page tools reuse the
  // API's block procedures through this. BETTER_AUTH_* are never read by those
  // procedures (auth is stubbed inside createServiceCaller), so placeholders
  // are safe; Typesense coords are forwarded when present so created pages get
  // indexed.
  const apiEnv: Env = {
    DATABASE_URL: env.databaseUrl,
    BETTER_AUTH_URL: '',
    BETTER_AUTH_SECRET: '',
    WEB_ORIGIN: '',
    ...(env.typesenseUrl ? { TYPESENSE_URL: env.typesenseUrl } : {}),
    ...(env.typesenseApiKey ? { TYPESENSE_API_KEY: env.typesenseApiKey } : {}),
  };
  const caller = createServiceCaller({ db, env: apiEnv, actorUserId: token.userId });

  return {
    db,
    workspaceId: token.workspaceId,
    userId: token.userId,
    caller,
    allowLocalPath: opts.allowLocalPath,
    ...(env.syncInternalUrl && env.syncInternalSecret
      ? { docWrite: { url: env.syncInternalUrl, secret: env.syncInternalSecret } }
      : {}),
  };
}
