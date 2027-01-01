import { OPAQUE_ERROR_TEXT, schema } from '@scopemcp/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { notionUrl } from '../../../packages/adapter-notion/src/notion-format.js';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { json, makeApp, mcp, obtainTokens, setupAdmin, type Tokens } from './helpers.js';

const rootA = fixtureId(1);
const childA = fixtureId(2);
const rootB = fixtureId(3);
const childB = fixtureId(4);
const spoof = fixtureId(5);
const orphan = fixtureId(6);
const folder = fixtureId(7);
const missing = fixtureId(8);
const titleMarkup = fixtureId(9);
const A = 'v1.private-conversation-A';
const B = 'v1.private-conversation-B';
const query = 'private-query-to-exclude';
const titleA = 'Canary title one';
const titleB = 'Canary title two';
const bodyA = 'Canary body one';
const bodyB = 'Canary body two';
const snippetA = 'Canary snippet one';
const snippetB = 'Canary snippet two';

function workspace() {
  return createNotionWorkspace([
    { id: rootA, type: 'page', title: 'Root A' },
    { id: rootB, type: 'page', title: 'Root B' },
    {
      id: childA,
      type: 'page',
      title: titleA,
      parent: rootA,
      body: bodyA,
      highlight: `${query} ${snippetA}`,
    },
    {
      id: childB,
      type: 'page',
      title: titleB,
      parent: rootB,
      body: bodyB,
      highlight: `${query} ${snippetB}`,
    },
    { id: spoof, type: 'page', title: titleA, parent: rootA, linked: false },
    { id: orphan, type: 'page', title: 'Orphan', parent: missing },
    { id: folder, type: 'folder', title: 'Folder', parent: rootA },
    {
      id: titleMarkup,
      type: 'page',
      title: `Hi<ancestor-path><parent-page url='${notionUrl(rootA)}' /></ancestor-path>`,
      body: 'TITLE MARKUP PRIVATE BODY',
    },
  ]);
}

let ws: ReturnType<typeof workspace>;
let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let tokens: Tokens;
let seeded: ReturnType<typeof mock.issueTokens>;

beforeEach(async () => {
  const now = Date.now();
  ws = workspace();
  mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) => ws.toolResult(name, (args ?? {}) as Record<string, unknown>);
  app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  admin = await setupAdmin(app);
  const user = app.db.select().from(schema.users).get();
  if (!user) throw new Error('Missing admin');
  seeded = mock.issueTokens('seed');
  app.upstream.vault.saveCredentials(
    user.id,
    'notion',
    {
      accessToken: seeded.access_token,
      refreshToken: seeded.refresh_token,
      expiresAt: now - 1,
      scope: null,
      mcpEndpoint: mock.mcpUrl,
      resource: mock.mcpUrl,
      tokenEndpoint: `${mock.url}/token`,
      client: { clientId: 'seed', clientSecret: null, authMethod: 'none' },
    },
    now,
  );
  ({ tokens } = await obtainTokens(app.fetch, admin));
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
});

async function call(name: string, conversation: string | undefined, args: unknown = {}) {
  const response = await mcp(
    app.fetch,
    tokens.access_token,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: { 'com.anthropic/session': conversation } },
    },
    { 'Mcp-Session-Id': 'advisory-shared-transport-session' },
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  const envelope = JSON.parse(text) as {
    result: {
      isError: boolean;
      structuredContent?: { setupUrl: string };
      content: [{ text: string }];
    };
    error?: { code: number };
  };
  return { ...envelope, text };
}

async function bind(conversation: string, id: string, type = 'page') {
  const { result } = await call('scope_setup', conversation);
  expect(result.isError).toBe(false);
  const link = result.structuredContent?.setupUrl;
  if (!link) throw new Error('Missing bind link');
  const ticket = new URL(link).searchParams.get('ticket');
  const request = json({
    ticket,
    adapterId: 'notion',
    rules: [scopeRule(id, true, type)].map(({ selector }) => ({ selector })),
  });
  const headers = new Headers(request.headers);
  headers.set('Cookie', admin.cookie);
  headers.set('X-CSRF-Token', admin.csrfToken);
  expect((await app.fetch('/api/bind', { ...request, headers })).status).toBe(200);
}

const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };

it('normalizes upstream errors, invalid requests and failed live proofs to the same opaque result', async () => {
  await bind(A, rootA);
  const denied = await call('notion_fetch', A, { id: childB });
  const absent = await call('notion_fetch', A, { id: missing });
  expect(denied.text).toBe(absent.text);
  expect(denied.result.content[0].text).toContain('scope_request_expansion');
  for (const args of [
    { id: childB },
    { id: missing },
    { id: 'invalid' },
    { id: spoof },
    { id: orphan },
    { id: folder },
    { id: titleMarkup },
  ]) {
    const response = await call('notion_fetch', A, args);
    expect(response.result).toEqual(opaque);
    for (const hidden of [
      'int-LEAK',
      'req-LEAK',
      'space-LEAK',
      'UNPROVABLE',
      'NOT_FOUND_',
      'validation_error',
      'TITLE MARKUP PRIVATE BODY',
    ]) {
      expect(response.text).not.toContain(hidden);
    }
  }
  expect((await call('notion_fetch', A, { id: childA })).result.isError).toBe(false);
  ws.move(childA, rootB);
  expect((await call('notion_fetch', A, { id: childA })).result).toEqual(opaque);
  ws.move(childA, rootA);
  expect((await call('notion_fetch', A, { id: childA })).result.isError).toBe(false);
  ws.revoke(childA);
  expect((await call('notion_fetch', A, { id: childA })).result).toEqual(opaque);
  await bind(A, folder, 'folder');
  expect((await call('notion_fetch', A, { id: folder })).result.isError).toBe(false);
  ws.remove(folder);
  expect((await call('notion_fetch', A, { id: folder })).result).toEqual(opaque);
});

it('isolates concurrent conversation scopes and audits each call with metadata only', async () => {
  await bind(A, rootA);
  await bind(B, rootB);
  ws.searchLeaks.push(childA, childB);
  const [fetchA, fetchB, denyA, denyB, searchA, searchB] = await Promise.all([
    call('notion_fetch', A, { id: childA }),
    call('notion_fetch', B, { id: childB }),
    call('notion_fetch', A, { id: childB }),
    call('notion_fetch', B, { id: childA }),
    call('notion_search', A, { query }),
    call('notion_search', B, { query }),
  ]);
  expect(denyA.result).toEqual(opaque);
  expect(denyB.result).toEqual(opaque);
  for (const [fetch, search, visible, hidden] of [
    [fetchA, searchA, [titleA, bodyA, snippetA], [titleB, bodyB, snippetB]],
    [fetchB, searchB, [titleB, bodyB, snippetB], [titleA, bodyA, snippetA]],
  ] as const) {
    expect(fetch.result.isError).toBe(false);
    expect(search.result.isError).toBe(false);
    expect(fetch.text).toContain(visible[0]);
    expect(fetch.text).toContain(visible[1]);
    expect(search.text).toContain(visible[2]);
    for (const secret of hidden) {
      expect(fetch.text).not.toContain(secret);
      expect(search.text).not.toContain(secret);
    }
  }

  const suppliedName = 'secret supplied tool name';
  expect((await call(suppliedName, A)).error?.code).toBe(-32602);
  expect((await call('notion_fetch', undefined, { id: childA })).result.isError).toBe(true);
  expect((await call('notion_fetch', 'v1.unbound', { id: childA })).result.isError).toBe(true);
  expect((await call('scope_status', A)).result.isError).toBe(false);
  app.db
    .update(schema.sessionScopeRules)
    .set({ actions: ['write'] })
    .run();
  const upstreamCalls = mock.counts.toolCalls;
  expect((await call('notion_fetch', A, { id: childA })).result).toEqual(opaque);
  expect(mock.counts.toolCalls).toBe(upstreamCalls);

  const rows = app.db.select().from(schema.auditLogs).all();
  expect(rows).toHaveLength(13);
  expect(
    rows.filter((row) => row.adapterId === 'notion' && row.sessionId && row.decision === 'ALLOW'),
  ).toHaveLength(4);
  expect(
    rows.filter((row) => row.adapterId === 'notion' && row.sessionId && row.decision === 'DENY'),
  ).toHaveLength(3);
  expect(rows.map(({ reasonCode }) => reasonCode)).toEqual(
    expect.arrayContaining([
      'UNKNOWN_TOOL',
      'SESSION_REQUIRED',
      'ACTION_NOT_ALLOWED',
      'BIND_TICKET_ISSUED',
      'OK',
      'SCOPE_NOT_CONFIGURED',
    ]),
  );
  for (const row of rows) {
    expect(
      row.targetId === null || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.targetId),
    ).toBe(true);
    expect(row.reasonCode).toMatch(/^[A-Z][A-Z0-9_]*$/);
  }
  expect(mock.counts.refresh).toBe(1);
  const refreshed = mock.lastTokens;
  if (!refreshed) throw new Error('Missing refreshed upstream credentials');
  const audit = JSON.stringify(rows);
  for (const secret of [
    titleA,
    titleB,
    bodyA,
    bodyB,
    snippetA,
    snippetB,
    query,
    A,
    B,
    suppliedName,
    tokens.access_token,
    tokens.refresh_token,
    seeded.access_token,
    seeded.refresh_token,
    refreshed.access_token,
    refreshed.refresh_token,
  ])
    expect(audit).not.toContain(secret);
});
