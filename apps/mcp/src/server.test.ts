import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfirmStore } from './confirm.js';
import {
  createSynapseServer,
  DESTRUCTIVE_TOOLS,
  isWriteTool,
  parseProfile,
  TOOL_DEFINITIONS,
  toolGroups,
  toolInProfile,
  visibleTools,
  type ServerDeps,
} from './server.js';
import { fakeCaller, fakeDb, fakeToken } from './test-helpers.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

/** Connect a real MCP client to a server built from `overrides`. */
async function connect(overrides: Partial<ServerDeps> & { queue?: unknown[][] } = {}) {
  const { queue, ...rest } = overrides;
  const { db, calls } = fakeDb(queue);
  const token = rest.token ?? fakeToken();
  const server = createSynapseServer({
    db,
    token,
    ctx: { db, workspaceId: token.workspaceId, userId: token.userId, caller: fakeCaller() },
    transport: 'stdio',
    profile: ['full'],
    ...rest,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  open.push(() => client.close());
  return { client, calls };
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return content[0]?.text ?? '';
}

describe('tool catalogue', () => {
  it('has unique names and every tool is reachable through some profile', () => {
    const names = TOOL_DEFINITIONS.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      // Core tools have no group but are in every profile; all others need one.
      expect(toolInProfile(name, ['full'])).toBe(true);
      const grouped = toolGroups(name).length > 0;
      const core = toolInProfile(name, []);
      expect(grouped || core, `${name} has no group`).toBe(true);
    }
  });

  it('marks every destructive tool as a write tool', () => {
    for (const name of DESTRUCTIVE_TOOLS) {
      expect(isWriteTool(name), name).toBe(true);
      expect(TOOL_DEFINITIONS.some((d) => d.name === name), name).toBe(true);
    }
  });
});

describe('parseProfile', () => {
  it('defaults to full and accepts group lists', () => {
    expect(parseProfile(undefined)).toEqual({ ok: true, profile: ['full'] });
    expect(parseProfile('')).toEqual({ ok: true, profile: ['full'] });
    expect(parseProfile(' PM , docs,pm ')).toEqual({ ok: true, profile: ['pm', 'docs'] });
    expect(parseProfile('pm,full')).toEqual({ ok: true, profile: ['full'] });
  });

  it('rejects an unknown group', () => {
    const parsed = parseProfile('pm,nope');
    expect(parsed.ok).toBe(false);
  });
});

describe('visibleTools', () => {
  const base = { transport: 'stdio' as const, confirmDestructive: false };

  it('hides tools the token cannot call', () => {
    const tools = visibleTools({ ...base, scopes: ['read'], profile: ['full'] });
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    expect(tools.some((t) => t.name === 'synapse_whoami')).toBe(true);
    expect(tools.some((t) => t.name === 'synapse_create_pbi')).toBe(false);
  });

  it('shows everything to an admin on the full profile', () => {
    const tools = visibleTools({ ...base, scopes: ['admin'], profile: ['full'] });
    expect(tools.length).toBe(TOOL_DEFINITIONS.length);
  });

  it('narrows to a profile but keeps the orientation tools', () => {
    const names = visibleTools({ ...base, scopes: ['admin'], profile: ['pm'] }).map((t) => t.name);
    expect(names).toContain('synapse_create_pbi');
    expect(names).toContain('synapse_whoami');
    expect(names).toContain('synapse_search');
    expect(names).not.toContain('synapse_db_add_row');
    expect(names).not.toContain('synapse_send_message');
    expect(names.length).toBeLessThan(TOOL_DEFINITIONS.length / 2);
  });

  it('advertises human keys on reference arguments, including inside patch', () => {
    const tools = visibleTools({ ...base, scopes: ['admin'], profile: ['full'] });
    const update = tools.find((t) => t.name === 'synapse_update_pbi');
    const props = update?.inputSchema.properties as Record<string, { description?: string; properties?: Record<string, { description?: string }> }>;
    expect(props['pbiId']?.description).toContain('PBI-42');
    expect(props['patch']?.properties?.['sprintId']?.description).toContain('SP-3');
    // The catalogue itself is not mutated by decoration.
    const raw = TOOL_DEFINITIONS.find((d) => d.name === 'synapse_update_pbi');
    expect(JSON.stringify(raw)).not.toContain('PBI-42');
  });

  it('drops the local path variant and adds confirm over HTTP', () => {
    const tools = visibleTools({
      scopes: ['admin'],
      profile: ['full'],
      transport: 'http',
      confirmDestructive: true,
    });
    const upload = tools.find((t) => t.name === 'synapse_upload_image');
    expect(upload?.inputSchema.properties).not.toHaveProperty('path');
    expect(upload?.inputSchema.properties).toHaveProperty('dataUrl');
    const trash = tools.find((t) => t.name === 'synapse_trash_page');
    expect(trash?.inputSchema.properties).toHaveProperty('confirm');
    const create = tools.find((t) => t.name === 'synapse_create_page');
    expect(create?.inputSchema.properties).not.toHaveProperty('confirm');

    const stdio = visibleTools({ ...base, scopes: ['admin'], profile: ['full'] });
    expect(stdio.find((t) => t.name === 'synapse_upload_image')?.inputSchema.properties).toHaveProperty('path');
  });
});

describe('call pipeline (over the MCP protocol)', () => {
  it('lists through the protocol with the connection filters applied', async () => {
    const { client } = await connect({ token: fakeToken({ scopes: ['read'] }), profile: ['pm'] });
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('synapse_list_pbis');
    expect(names).not.toContain('synapse_create_pbi');
    expect(names).not.toContain('synapse_list_dbs');
  });

  it('refuses a write without the scope, and audits the refusal', async () => {
    const { client, calls } = await connect({ token: fakeToken({ scopes: ['read'] }) });
    const result = await client.callTool({ name: 'synapse_create_pbi', arguments: { title: 'x' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('lacks the scope');
    expect(calls).toContain('insert');
  });

  it('refuses a tool outside the profile and names the group to ask for', async () => {
    const { client } = await connect({ profile: ['pm'] });
    const result = await client.callTool({ name: 'synapse_list_dbs', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('profile');
    expect(textOf(result)).toContain('db');
  });

  it('stops serving once the token is no longer live', async () => {
    const { client } = await connect({ revalidate: async () => false });
    const result = await client.callTool({ name: 'synapse_get_overview', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('revoked or has expired');
  });

  it('rejects a key of the wrong type before touching the tool', async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: 'synapse_get_pbi', arguments: { pbiId: 'SBI-3' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('pbiId expects a PBI');
  });

  it('previews a destructive call, then commits only with the matching confirm token', async () => {
    const { client } = await connect({ confirm: new ConfirmStore() });

    const preview = await client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r1' },
    });
    expect(preview.isError).toBeFalsy();
    const body = JSON.parse(textOf(preview)) as { confirmationRequired: boolean; confirmToken: string };
    expect(body.confirmationRequired).toBe(true);

    // The token is bound to the arguments it previewed.
    const wrong = await client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r2', confirm: body.confirmToken },
    });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain('fresh preview');

    // ...and that failed attempt burned it.
    const reused = await client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r1', confirm: body.confirmToken },
    });
    expect(reused.isError).toBe(true);

    const second = await client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r1' },
    });
    const fresh = JSON.parse(textOf(second)) as { confirmToken: string };
    const committed = await client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r1', confirm: fresh.confirmToken },
    });
    expect(committed.isError).toBeFalsy();
    expect(textOf(committed)).not.toContain('confirmationRequired');
  });

  it('does not ask for confirmation without a confirm store, or for non-destructive tools', async () => {
    const plain = await connect();
    const direct = await plain.client.callTool({
      name: 'synapse_delete_reminder',
      arguments: { reminderId: 'r1' },
    });
    expect(textOf(direct)).not.toContain('confirmationRequired');

    const guarded = await connect({ confirm: new ConfirmStore() });
    const read = await guarded.client.callTool({ name: 'synapse_list_channels', arguments: {} });
    expect(textOf(read)).not.toContain('confirmationRequired');
  });
});
