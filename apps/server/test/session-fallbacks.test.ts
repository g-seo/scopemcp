import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVaultKeyring, schema, type VaultKeyring } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  BASE,
  bindConversation,
  human,
  loginOtherHuman,
  makeApp,
  mcpAt,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  tokensFor,
} from './helpers.js';

const { auditLogs, bindTickets, sessionScopeRules, workSessions } = schema;
const [rootA, childA, rootB, childB] = [fixtureId(1), fixtureId(2), fixtureId(3), fixtureId(4)];
const exam = '/mcp/p/exam-prep';
const interview = '/mcp/p/interview-prep';
const missing = '/mcp/p/missing-slug';
const firstKey = Buffer.alloc(32, 1).toString('base64');
const secondKey = Buffer.alloc(32, 2).toString('base64');
const ruleBody = (root: string) => ({ adapterId: 'notion', rules: [scopeRule(root)] });

function keyring(id: string, key: string, previous?: string) {
  return loadVaultKeyring({
    databasePath: ':memory:',
    env: { VAULT_KEY_ID: id, VAULT_MASTER_KEY: key, VAULT_PREVIOUS_KEYS: previous },
  });
}

let dir: string;
let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let workspace: ReturnType<typeof createNotionWorkspace>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let now: number;

function open(vaultKeyring = keyring('old', firstKey)) {
  return makeApp({
    dbPath: join(dir, 'scopes.db'),
    clock: () => now,
    notionMcpUrl: mock.mcpUrl,
    fetch: mock.fetch,
    vaultKeyring,
  });
}

function restart(vaultKeyring?: VaultKeyring) {
  app.db.$client.close();
  app = open(vaultKeyring);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scopemcp-fallbacks-'));
  now = Date.now();
  workspace = createNotionWorkspace([
    { id: rootA, type: 'page', title: 'Exam root' },
    { id: childA, type: 'page', title: 'Exam child', parent: rootA, body: 'Private exam notes' },
    { id: rootB, type: 'page', title: 'Interview root' },
    {
      id: childB,
      type: 'page',
      title: 'Interview child',
      parent: rootB,
      body: 'Private interview notes',
    },
  ]);
  mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  app = open();
  admin = await setupAdmin(app.fetch);
  seedNotion(app, mock, now);
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body?: object) => app.fetch(path, human(admin, { body }));

async function createProfile(slug: string, root: string) {
  const response = await post('/api/profiles', { slug, ...ruleBody(root) });
  expect(response.status).toBe(201);
  const profile = (await response.json()) as { id: string; mcpUrl: string };
  expect(profile).toMatchObject({
    slug,
    label: slug,
    mcpUrl: `${BASE}/mcp/p/${slug}`,
    ruleCount: 1,
  });
  return profile;
}

async function createSigned(root: string) {
  const response = await post('/api/signed-sessions', {
    label: '  Test scope  ',
    ...ruleBody(root),
  });
  expect(response.status).toBe(201);
  const session = (await response.json()) as { id: string; sessionToken: string };
  expect(session).toMatchObject({
    label: 'Test scope',
    sessionToken: expect.stringMatching(new RegExp(`^scp_${session.id}_[a-f0-9]{64}$`)),
    ruleCount: 1,
  });
  return session;
}

async function access(path: string | null = '/mcp') {
  const { tokens, client } = await tokensFor(app.fetch, admin, path === null ? null : BASE + path);
  return { accessToken: tokens.access_token, clientId: client.clientId };
}

type CallOptions = { path?: string; meta?: object; transportId?: string };
type ToolResult = {
  isError: boolean;
  content: { type: string; text: string }[];
  structuredContent?: object;
};

async function call(token: string, name: string, args: object = {}, options: CallOptions = {}) {
  const { path = '/mcp', meta, transportId } = options;
  const response = await mcpAt(
    app.fetch,
    path,
    token,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: meta },
    },
    transportId ? { 'Mcp-Session-Id': transportId } : undefined,
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

function audit() {
  return app.db.select().from(auditLogs).orderBy(auditLogs.id).all();
}

async function deny(
  error: string,
  operation: () => Promise<ToolResult>,
  sessionId: string | null = null,
) {
  const calls = mock.counts.toolCalls;
  const tickets = await app.db.$count(bindTickets);
  const before = audit().length;
  const denied = await operation();
  expect(denied).toMatchObject({ isError: true, structuredContent: { error } });
  expect(denied.content[0]?.text).toMatch(new RegExp(`^${error}:`));
  expect(denied.structuredContent).not.toHaveProperty('setupUrl');
  expect(audit().slice(before)).toMatchObject([{ decision: 'DENY', reasonCode: error, sessionId }]);
  expect(mock.counts.toolCalls).toBe(calls);
  expect(await app.db.$count(bindTickets)).toBe(tickets);
}

async function expectScope(
  token: string,
  allowed: string,
  denied: string,
  marker: string,
  options?: CallOptions,
  sessionToken?: string,
) {
  const fetch = (id: string) =>
    call(
      token,
      'notion_fetch',
      { id, ...(sessionToken ? { session_token: sessionToken } : {}) },
      options,
    );
  const result = await fetch(allowed);
  expect(result.isError).toBe(false);
  expect(JSON.stringify(result)).toContain(marker);
  expect(await fetch(denied)).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'ACCESS_DENIED_OR_NOT_FOUND' }],
  });
}

it('isolates profile scopes, ignores host metadata and fails closed for an unknown slug', async () => {
  const examProfile = await createProfile('exam-prep', rootA);
  await createProfile('interview-prep', rootB);
  const { accessToken: examToken } = await access(exam);
  const { accessToken: interviewToken } = await access(interview);
  for (const meta of [
    undefined,
    { 'com.anthropic/session': 'claude' },
    { 'openai/session': 'chatgpt' },
    { 'com.anthropic/session': 'claude', 'openai/session': 'chatgpt' },
  ]) {
    await expectScope(examToken, childA, childB, 'Private exam notes', { path: exam, meta });
    await expectScope(interviewToken, childB, childA, 'Private interview notes', {
      path: interview,
      meta,
    });
  }
  const status = await call(examToken, 'scope_status', {}, { path: exam });
  expect(status.structuredContent).toMatchObject({
    gateway: { mcpUrl: BASE + exam },
    session: { binding: 'profile_url', status: 'active' },
  });
  expect(await call(examToken, 'scope_setup', {}, { path: exam })).toMatchObject({
    isError: false,
    structuredContent: { manageUrl: `${BASE}/ui/sessions` },
  });
  for (const name of ['notion_fetch', 'unknown_tool']) {
    await deny('SESSION_HOPPING_DETECTED', () =>
      call(examToken, name, { id: childA, session_token: null }, { path: exam }),
    );
  }

  const { accessToken: unknownToken } = await access(missing);
  const initialized = await mcpAt(app.fetch, missing, unknownToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
  });
  expect(initialized.status).toBe(200);
  const tools = await mcpAt(app.fetch, missing, unknownToken, TOOLS_LIST);
  expect(tools.status).toBe(200);
  expect(await tools.text()).not.toContain('session_token');
  for (const tool of ['scope_status', 'scope_setup', 'notion_fetch']) {
    await deny('PROFILE_NOT_FOUND', () =>
      call(unknownToken, tool, { id: childA }, { path: missing }),
    );
  }
  expect(await app.db.$count(workSessions)).toBe(2);

  const rules = await post(`/api/sessions/${examProfile.id}/rules`, ruleBody(rootB));
  expect(rules.status).toBe(200);
  expect(await rules.json()).toEqual({ ok: true, ruleCount: 1 });
  await expectScope(examToken, childB, childA, 'Private interview notes', { path: exam });
  expect((await post(`/api/sessions/${examProfile.id}/revoke`)).status).toBe(200);
  await deny(
    'SCOPE_NOT_CONFIGURED',
    () => call(examToken, 'notion_fetch', { id: childB }, { path: exam }),
    examProfile.id,
  );
  const duplicate = await post('/api/profiles', { slug: 'exam-prep', ...ruleBody(rootA) });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ error: 'slug_taken' });
  expect(await app.db.$count(bindTickets)).toBe(0);
});

it('rejects invalid signed sessions before issuing tickets or calling upstream', async () => {
  const { accessToken } = await access();
  const signed = await createSigned(rootA);
  const deleted = await createSigned(rootB);
  app.db.delete(workSessions).where(eq(workSessions.id, deleted.id)).run();
  const other = await loginOtherHuman(app);
  const crossUserToken = app.upstream.sessionTokens.sign(other.id, signed.id);
  const tampered =
    signed.sessionToken.slice(0, -1) + (signed.sessionToken.endsWith('0') ? '1' : '0');
  await deny('SESSION_REQUIRED', () => call(accessToken, 'scope_setup'));
  for (const session_token of [
    tampered,
    'scp_invalid',
    123,
    crossUserToken,
    deleted.sessionToken,
  ]) {
    await deny('INVALID_SESSION_TOKEN', () =>
      call(accessToken, 'notion_fetch', { id: childA, session_token }),
    );
  }

  restart(keyring('new', secondKey, `old:${firstKey}`));
  await expectScope(
    accessToken,
    childA,
    childB,
    'Private exam notes',
    undefined,
    signed.sessionToken,
  );
  const fresh = await app.fetch(
    `/api/sessions/${signed.id}/token`,
    human(admin, { method: 'GET' }),
  );
  expect(fresh.status).toBe(200);
  const { sessionToken: currentCode } = (await fresh.json()) as { sessionToken: string };
  expect(currentCode).not.toBe(signed.sessionToken);

  restart(keyring('new', secondKey));
  await deny('INVALID_SESSION_TOKEN', () =>
    call(accessToken, 'notion_fetch', { id: childA, session_token: signed.sessionToken }),
  );
  expect((await post(`/api/sessions/${signed.id}/revoke`)).status).toBe(200);
  for (const name of ['scope_status', 'scope_setup', 'notion_fetch', 'scope_request_expansion']) {
    await deny(
      'SCOPE_NOT_CONFIGURED',
      () => call(accessToken, name, { id: childA, session_token: currentCode }),
      signed.id,
    );
  }
  expect(app.db.select().from(workSessions).get()).toMatchObject({
    id: signed.id,
    externalKey: signed.id,
    status: 'revoked',
  });
  const listed = await app.fetch('/api/sessions', human(admin, { method: 'GET' }));
  expect(await listed.json()).toMatchObject({ sessions: [{ id: signed.id, clientBound: false }] });
  expect(await app.db.$count(bindTickets)).toBe(0);
});

it('keeps signed scopes across restarts and denies both OAuth-client and MCP-session hopping', async () => {
  const first = await access();
  const second = await access();
  const a = await createSigned(rootA);
  const b = await createSigned(rootB);
  const { accessToken } = first;
  const initialize = await mcpAt(app.fetch, '/mcp', accessToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
  });
  const transportId = initialize.headers.get('Mcp-Session-Id');
  if (!transportId) throw new Error('Missing MCP session ID');
  const opts = { transportId };
  const aArgs = { id: childA, session_token: a.sessionToken };
  const bArgs = { id: childB, session_token: b.sessionToken };
  for (const meta of [
    { 'openai/session': '' },
    { 'com.anthropic/session': 'claude', 'openai/session': 'chatgpt' },
  ]) {
    await deny('SESSION_HOPPING_DETECTED', () =>
      call(accessToken, 'notion_fetch', aArgs, { meta }),
    );
  }

  await expectScope(accessToken, childA, childB, 'Private exam notes', opts, a.sessionToken);
  await deny(
    'SESSION_HOPPING_DETECTED',
    () => call(accessToken, 'notion_fetch', bArgs, opts),
    b.id,
  );
  await expectScope(
    accessToken,
    childB,
    childA,
    'Private interview notes',
    undefined,
    b.sessionToken,
  );
  await deny(
    'SESSION_HOPPING_DETECTED',
    () => call(second.accessToken, 'notion_fetch', aArgs),
    a.id,
  );

  restart();
  await expectScope(accessToken, childB, childA, 'Private interview notes', opts, b.sessionToken);
  await expectScope(accessToken, childA, childB, 'Private exam notes', undefined, a.sessionToken);
  await deny(
    'SESSION_HOPPING_DETECTED',
    () => call(second.accessToken, 'notion_fetch', aArgs),
    a.id,
  );
  for (const value of ['session_token', a.sessionToken, b.sessionToken]) {
    expect(JSON.stringify(workspace.calls)).not.toContain(value);
    expect(JSON.stringify(audit())).not.toContain(value);
  }

  const expansion = await call(accessToken, 'scope_request_expansion', {
    session_token: a.sessionToken,
    adapterId: 'notion',
    selector: scopeRule(rootB).selector,
    reason: 'Read the interview root',
  });
  expect(expansion.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
  expect(JSON.stringify(app.db.select().from(schema.approvalRequests).all())).not.toContain(
    a.sessionToken,
  );
  expect((await post(`/api/sessions/${a.id}/rules`, ruleBody(rootA))).status).toBe(200);
  expect(app.db.select().from(schema.approvalRequests).get()?.status).toBe('EXPIRED');

  const reset = await post(`/api/sessions/${a.id}/reset-client`);
  expect(reset.status).toBe(200);
  expect(audit().at(-1)).toMatchObject({
    sessionId: a.id,
    decision: 'REVOKED',
    reasonCode: 'CLIENT_BINDING_RESET',
  });
  expect(
    app.db.select().from(workSessions).where(eq(workSessions.id, a.id)).get()?.externalKey,
  ).toBe(a.id);
  expect((await call(second.accessToken, 'notion_fetch', aArgs)).isError).toBe(false);
  expect(
    app.db.select().from(workSessions).where(eq(workSessions.id, a.id)).get()?.externalKey,
  ).toBe(`${a.id}:${second.clientId}`);
  await deny('SESSION_HOPPING_DETECTED', () => call(accessToken, 'notion_fetch', aArgs), a.id);
  expect(await app.db.$count(bindTickets)).toBe(0);
});

it('requires a human cookie and CSRF on fallback APIs, protects ownership and keeps secrets out of session lists', async () => {
  const { accessToken, clientId } = await access(null);
  const signed = await createSigned(rootA);
  const profile = await createProfile('exam-prep', rootA);
  const hostKey = 'private-host-conversation-key';
  await bindConversation(app.fetch, accessToken, admin, hostKey, scopeRule(rootA).selector);
  expect(
    (await call(accessToken, 'notion_fetch', { id: childA, session_token: signed.sessionToken }))
      .isError,
  ).toBe(false);
  const tokenPath = `/api/sessions/${signed.id}/token`;
  const browseBody = { adapterId: 'notion', url: `https://www.notion.so/${rootA}` };
  const endpoints = [
    { path: '/api/sessions/browse', body: browseBody },
    { path: '/api/profiles', body: { slug: 'third', ...ruleBody(rootB) } },
    { path: '/api/signed-sessions', body: ruleBody(rootB) },
    { path: `/api/sessions/${profile.id}/rules`, body: ruleBody(rootB), owned: true },
    { path: `/api/sessions/${signed.id}/rules`, body: ruleBody(rootB), owned: true },
    { path: tokenPath, method: 'GET', owned: true },
    { path: `/api/sessions/${signed.id}/reset-client`, owned: true },
  ] as const;
  const other = await loginOtherHuman(app);
  const snapshot = () => ({
    sessions: app.db.select().from(workSessions).all(),
    rules: app.db.select().from(sessionScopeRules).all(),
    audit: audit(),
    calls: mock.counts.toolCalls,
  });
  const before = snapshot();
  for (const endpoint of endpoints) {
    const { path } = endpoint;
    const method = 'method' in endpoint ? endpoint.method : 'POST';
    const body = 'body' in endpoint ? endpoint.body : undefined;
    const request = { method, body } as const;
    expect((await app.fetch(path, human(admin, { ...request, bearer: accessToken }))).status).toBe(
      403,
    );
    expect((await app.fetch(path, human(undefined, request))).status).toBe(401);
    for (const csrf of [null, 'forged']) {
      expect((await app.fetch(path, human(admin, { ...request, csrf }))).status).toBe(403);
    }
    if ('owned' in endpoint) {
      expect((await app.fetch(path, human(other, request))).status).toBe(404);
    }
  }
  expect(snapshot()).toEqual(before);
  const retrieved = await app.fetch(tokenPath, human(admin, { method: 'GET' }));
  expect(retrieved.status).toBe(200);
  expect(await retrieved.json()).toEqual({ sessionToken: signed.sessionToken });

  const list = await app.fetch('/api/sessions', human(admin, { method: 'GET' }));
  expect(list.status).toBe(200);
  const text = await list.text();
  for (const secret of [hostKey, signed.sessionToken, clientId, 'externalKey']) {
    expect(text).not.toContain(secret);
  }
  expect(JSON.parse(text)).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ id: signed.id, clientBound: true }),
      expect.objectContaining({ id: profile.id, profileUrl: BASE + exam }),
    ]),
  });

  const tickets = await app.db.$count(bindTickets);
  const browse = await post('/api/sessions/browse', browseBody);
  expect(browse.status).toBe(200);
  expect(await browse.json()).toMatchObject({
    root: { resourceId: rootA, title: 'Exam root' },
    children: [{ resourceId: childA, title: 'Exam child' }],
  });
  expect(await app.db.$count(bindTickets)).toBe(tickets);
  expect((await post('/api/sessions/browse', { ...browseBody, url: 'invalid' })).status).toBe(400);
});
