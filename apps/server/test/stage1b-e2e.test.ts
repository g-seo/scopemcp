import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVaultKeyring, OPAQUE_ERROR_TEXT, schema, type VaultKeyring } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  approve,
  authorizeQuery,
  BASE,
  bindConversation,
  expectNotionToolAnnotations,
  form,
  human,
  loginOtherHuman,
  makeApp,
  mcpAt,
  pkce,
  registerClient,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
  tokensFor,
} from './helpers.js';

const { approvalRequests, auditLogs, bindTickets, sessionScopeRules, workSessions } = schema;
const [rootA, childA, rootB, childB, rootC, rootD] = [
  fixtureId(1),
  fixtureId(2),
  fixtureId(3),
  fixtureId(4),
  fixtureId(5),
  fixtureId(6),
];
const query = 'private-search-canary';
const reason = 'Private expansion reason canary';
const alpha = { body: 'Private alpha body', snippet: 'Private alpha snippet' };
const beta = { body: 'Private beta body', snippet: 'Private beta snippet' };
const documents = [
  { id: rootA, title: 'Root alpha canary' },
  {
    id: childA,
    title: 'Child alpha canary',
    parent: rootA,
    body: alpha.body,
    highlight: `${query} ${alpha.snippet}`,
  },
  { id: rootB, title: 'Root beta canary' },
  {
    id: childB,
    title: 'Child beta canary',
    parent: rootB,
    body: beta.body,
    highlight: `${query} ${beta.snippet}`,
  },
  { id: rootC, title: 'Expansion gamma canary', body: 'Private gamma body' },
  { id: rootD, title: 'Expansion delta canary', body: 'Private delta body' },
];
const opaque = { isError: true, content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }] };
const firstKey = Buffer.alloc(32, 1).toString('base64');
const secondKey = Buffer.alloc(32, 2).toString('base64');

let dir: string;
let now: number;
let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let workspace: ReturnType<typeof createNotionWorkspace>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let auditCanaries: string[];

function keyring(id: string, key: string, previous?: string) {
  return loadVaultKeyring({
    databasePath: ':memory:',
    env: { VAULT_KEY_ID: id, VAULT_MASTER_KEY: key, VAULT_PREVIOUS_KEYS: previous },
  });
}

function open(vaultKeyring = keyring('old', firstKey)) {
  return makeApp({
    dbPath: join(dir, 'scopes.db'),
    clock: () => now,
    notionMcpUrl: mock.mcpUrl,
    fetch: mock.fetch,
    vaultKeyring,
  });
}

function restart(vaultKeyring: VaultKeyring) {
  app.db.$client.close();
  app = open(vaultKeyring);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scopemcp-stage1b-'));
  now = Date.now();
  workspace = createNotionWorkspace(documents.map((doc) => ({ ...doc, type: 'page' })));
  mock = await startMockNotionUpstream({ http: false });
  mock.expiresIn = 120;
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  app = open();
  admin = await setupAdmin(app);
  const { seeded } = seedNotion(app, mock, now);
  auditCanaries = [
    ...documents.flatMap(({ title, body, highlight }) => [title, body, highlight]),
    alpha.snippet,
    beta.snippet,
    query,
    reason,
    admin.cookie,
    admin.csrfToken,
    ...tokenSecrets(seeded),
  ].filter((secret): secret is string => Boolean(secret));
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

function tokenSecrets(tokens: Pick<Tokens, 'access_token' | 'refresh_token'>) {
  return [tokens.access_token, tokens.refresh_token];
}

const get = (path: string) => app.fetch(path, human(admin, { method: 'GET' }));
const post = (path: string, body?: object) => app.fetch(path, human(admin, { body }));
const ruleBody = (root: string) => ({ adapterId: 'notion', rules: [scopeRule(root, true)] });
const readSession = (id: string) =>
  app.db.select().from(workSessions).where(eq(workSessions.id, id)).get();

async function createProfile(slug: string, root: string) {
  const response = await post('/api/profiles', { slug, ...ruleBody(root) });
  expect(response.status).toBe(201);
  const profile = (await response.json()) as { id: string; mcpUrl: string };
  expect(profile.mcpUrl).toBe(`${BASE}/mcp/p/${slug}`);
  return profile;
}

async function createSigned(root: string) {
  const response = await post('/api/signed-sessions', ruleBody(root));
  expect(response.status).toBe(201);
  const session = (await response.json()) as { id: string; sessionToken: string };
  expect(session.sessionToken).toMatch(new RegExp(`^scp_${session.id}_[0-9a-f]{64}$`));
  return session;
}

async function access(path: string | null = '/mcp') {
  const { tokens, client } = await tokensFor(app.fetch, admin, path === null ? null : BASE + path);
  auditCanaries.push(...tokenSecrets(tokens));
  return { token: tokens.access_token, clientId: client.clientId };
}

type CallOptions = { path?: string; meta?: object; transportId?: string };
type ToolResult = {
  isError: boolean;
  content: { type: string; text: string }[];
  structuredContent?: { requestId?: string; setupUrl?: string; error?: string };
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

type ToolCall = (name: string, args?: object) => Promise<ToolResult>;
type ScopePair = { a: ToolCall; b: ToolCall; aId: string; bId: string };

function expectDocument(result: ToolResult, marker: string) {
  expect(result.isError).toBe(false);
  expect(JSON.stringify(result)).toContain(marker);
}

async function exerciseScopes({ a, b, aId, bId, bearer }: ScopePair & { bearer: string }) {
  const [ownA, ownB, otherA, otherB] = await Promise.all([
    a('notion_fetch', { id: childA }),
    b('notion_fetch', { id: childB }),
    a('notion_fetch', { id: childB }),
    b('notion_fetch', { id: childA }),
  ]);
  expectDocument(ownA, alpha.body);
  expectDocument(ownB, beta.body);
  expect(otherA).toEqual(opaque);
  expect(otherB).toEqual(opaque);

  workspace.searchLeaks.push(childA, childB);
  const [searchA, searchB] = await Promise.all([
    a('notion_search', { query }),
    b('notion_search', { query }),
  ]);
  expectDocument(searchA, alpha.snippet);
  expectDocument(searchB, beta.snippet);
  expect(JSON.stringify(searchA)).not.toContain(beta.snippet);
  expect(JSON.stringify(searchB)).not.toContain(alpha.snippet);

  async function expand(target: string) {
    expect(await a('notion_fetch', { id: target })).toEqual(opaque);
    const result = await a('scope_request_expansion', {
      adapterId: 'notion',
      selector: scopeRule(target, false).selector,
      reason,
    });
    expect(result.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
    const id = result.structuredContent?.requestId;
    if (!id) throw new Error('Missing approval request ID');
    const path = `/api/approvals/${id}`;
    const detail = await get(path);
    expect(detail.status).toBe(200);
    const { csrfNonce, session } = (await detail.json()) as {
      csrfNonce: string;
      session: { id: string };
    };
    expect(session.id).toBe(aId);
    expect(csrfNonce).toBeTruthy();
    auditCanaries.push(csrfNonce);
    return { id, path, body: { csrfNonce } };
  }

  const expansion = await expand(rootC);
  const settings = { bearer, body: expansion.body };
  for (const credentials of [human(undefined, settings), human(admin, settings)]) {
    expect((await app.fetch(`${expansion.path}/approve`, credentials)).status).toBe(403);
  }
  expect(
    app.db.select().from(approvalRequests).where(eq(approvalRequests.id, expansion.id)).get()
      ?.status,
  ).toBe('PENDING');
  expect(await a('notion_fetch', { id: rootC })).toEqual(opaque);
  const approved = await post(`${expansion.path}/approve`, expansion.body);
  expect(approved.status).toBe(200);
  expect(await approved.json()).toEqual({
    ok: true,
    status: 'APPROVED',
    allowed: expect.any(Object),
  });
  expectDocument(await a('notion_fetch', { id: rootC }), 'Private gamma body');
  expect(await b('notion_fetch', { id: rootC })).toEqual(opaque);

  const rejected = await expand(rootD);
  const denied = await post(`${rejected.path}/deny`, rejected.body);
  expect(denied.status).toBe(200);
  expect(await denied.json()).toEqual({ ok: true, status: 'DENIED' });
  expect(await a('notion_fetch', { id: rootD })).toEqual(opaque);

  const rules = app.db.select().from(sessionScopeRules).all();
  const added = rules.find(
    (rule) => rule.sessionId === aId && rule.addedVia === 'expansion_approval',
  );
  if (!added) throw new Error('Missing approved rule');
  expect(added.selector).toEqual(scopeRule(rootC, false).selector);
  expect(rules.filter((rule) => rule.sessionId === bId).map((rule) => rule.selector)).toEqual([
    scopeRule(rootB, true).selector,
  ]);
  return added.id;
}

async function exerciseRevocation({ a, b, aId, bId, ruleId }: ScopePair & { ruleId: string }) {
  const path = `/api/sessions/${aId}`;
  expect((await post(`${path}/rules/${ruleId}/revoke`)).status).toBe(200);
  expect(await a('notion_fetch', { id: rootC })).toEqual(opaque);
  expectDocument(await a('notion_fetch', { id: childA }), alpha.body);
  expect((await post(`${path}/revoke`)).status).toBe(200);
  expect(readSession(aId)?.status).toBe('revoked');
  const calls = mock.counts.toolCalls;
  const revoked = await a('notion_fetch', { id: childA });
  expect(revoked).toMatchObject({
    isError: true,
    structuredContent: { error: 'SCOPE_NOT_CONFIGURED' },
  });
  expect(mock.counts.toolCalls).toBe(calls);
  const setupUrl = revoked.structuredContent?.setupUrl;
  if (setupUrl) {
    const ticket = new URL(setupUrl).searchParams.get('ticket');
    if (ticket) auditCanaries.push(ticket);
  }
  expectDocument(await b('notion_fetch', { id: childB }), beta.body);
  expect(readSession(bId)?.status).toBe('active');
}

async function expectZeroLeak(secrets: string[] = []) {
  const rows = audit();
  const response = await get('/api/audit?limit=500');
  expect(response.status).toBe(200);
  const text = await response.text();
  const { entries } = JSON.parse(text) as { entries: object[] };
  expect(entries).toEqual(rows.toReversed().map(({ userId: _owner, ...row }) => row));
  expect(rows.map(({ reasonCode }) => reasonCode)).toEqual(
    expect.arrayContaining([
      'EXPANSION_REQUESTED',
      'HUMAN_APPROVED',
      'HUMAN_DENIED',
      'RULE_REVOKED',
      'SESSION_REVOKED',
    ]),
  );
  const serializedRows = JSON.stringify(rows);
  const refreshed = mock.lastTokens;
  if (!refreshed) throw new Error('Missing refreshed upstream credentials');
  for (const secret of [...auditCanaries, ...tokenSecrets(refreshed), ...secrets]) {
    expect(serializedRows).not.toContain(secret);
    expect(text).not.toContain(secret);
  }
}

it('isolates two ChatGPT conversations over confidential DCR', async () => {
  const metadata = await app.fetch('/.well-known/oauth-authorization-server');
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toMatchObject({
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: expect.arrayContaining(['client_secret_basic']),
  });
  const client = await registerClient(
    app.fetch,
    'https://chatgpt.com/connector_platform_oauth_redirect',
    {
      token_endpoint_auth_method: 'client_secret_basic',
      client_name: 'ChatGPT',
    },
  );
  expect(client.clientSecret).toBeTruthy();
  if (!client.clientSecret) throw new Error('Missing confidential client secret');
  const keys = pkce();
  const params = authorizeQuery(client, keys);
  expect((await get(`/authorize?${params}`)).status).toBe(200);
  const code = await approve(app.fetch, admin, params);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: client.redirectUri,
    code,
    code_verifier: keys.verifier,
  });
  const withoutSecret = new URLSearchParams(body);
  withoutSecret.set('client_id', client.clientId);
  const unauthenticated = await app.fetch('/token', form(withoutSecret));
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: 'invalid_client' });
  const basic = Buffer.from(
    `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
  ).toString('base64');
  const response = await app.fetch('/token', form(body, { Authorization: `Basic ${basic}` }));
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as Tokens;
  const token = tokens.access_token;
  await expectNotionToolAnnotations(app.fetch, token);

  const c1 = 'openai-conversation-alpha-canary';
  const c2 = 'openai-conversation-beta-canary';
  const tickets = await Promise.all([
    bindConversation(
      app.fetch,
      token,
      admin,
      c1,
      scopeRule(rootA, true).selector,
      'openai/session',
    ),
    bindConversation(
      app.fetch,
      token,
      admin,
      c2,
      scopeRule(rootB, true).selector,
      'openai/session',
    ),
  ]);
  const rows = app.db.select().from(workSessions).all();
  const a = rows.find((row) => row.externalKey === c1);
  const b = rows.find((row) => row.externalKey === c2);
  if (!a || !b) throw new Error('Missing ChatGPT sessions');
  expect([a.bindingKind, b.bindingKind]).toEqual(['openai_session', 'openai_session']);
  const chat =
    (key: string): ToolCall =>
    (name, args) =>
      call(token, name, args, { meta: { 'openai/session': key } });
  const pair = { a: chat(c1), b: chat(c2), aId: a.id, bId: b.id };
  const ruleId = await exerciseScopes({ ...pair, bearer: token });

  const signed = await createSigned(rootB);
  await deny('SESSION_HOPPING_DETECTED', () =>
    pair.a('scope_status', { session_token: signed.sessionToken }),
  );
  const claudeKey = 'ambiguous-claude-key-canary';
  await deny('AMBIGUOUS_SESSION_META', () =>
    call(
      token,
      'scope_status',
      {},
      {
        meta: { 'openai/session': c1, 'com.anthropic/session': claudeKey },
      },
    ),
  );

  await exerciseRevocation({ ...pair, ruleId });
  await expectZeroLeak([
    c1,
    c2,
    claudeKey,
    signed.sessionToken,
    client.clientSecret,
    code,
    keys.verifier,
    ...tickets.filter((ticket): ticket is string => ticket !== null),
    ...tokenSecrets(tokens),
  ]);
});

it('isolates two Profile URLs with strict RFC 8707 resource binding', async () => {
  const browse = await post('/api/sessions/browse', { adapterId: 'notion', url: rootA });
  expect(browse.status).toBe(200);
  expect(await browse.json()).toMatchObject({
    root: { resourceId: rootA, title: 'Root alpha canary', hasChildren: true },
    children: [expect.objectContaining({ resourceId: childA, title: 'Child alpha canary' })],
  });
  const [a, b] = await Promise.all([
    createProfile('alpha-profile', rootA),
    createProfile('beta-profile', rootB),
  ]);
  const aPath = new URL(a.mcpUrl).pathname;
  const bPath = new URL(b.mcpUrl).pathname;
  const [alphaAccess, betaAccess, baseAccess, defaultAccess] = await Promise.all([
    access(aPath),
    access(bPath),
    access(),
    access(null),
  ]);
  const prm = (path: string) => `/.well-known/oauth-protected-resource${path}`;
  const metadata = await app.fetch(prm(aPath));
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toMatchObject({ resource: a.mcpUrl });

  for (const [path, token] of [
    [bPath, alphaAccess.token],
    ['/mcp', alphaAccess.token],
    [aPath, betaAccess.token],
    [aPath, baseAccess.token],
    [aPath, defaultAccess.token],
  ] as const) {
    const rejected = await mcpAt(app.fetch, path, token, TOOLS_LIST);
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get('WWW-Authenticate')).toContain(
      `resource_metadata="${BASE}${prm(path)}"`,
    );
  }
  expect((await mcpAt(app.fetch, '/mcp', defaultAccess.token, TOOLS_LIST)).status).toBe(200);
  const meta = {
    'com.anthropic/session': 'profile-ignored-claude-key',
    'openai/session': 'profile-ignored-chatgpt-key',
  };
  const pair: ScopePair = {
    a: (name, args) => call(alphaAccess.token, name, args, { path: aPath, meta }),
    b: (name, args) => call(betaAccess.token, name, args, { path: bPath }),
    aId: a.id,
    bId: b.id,
  };
  const ruleId = await exerciseScopes({ ...pair, bearer: alphaAccess.token });

  const ignoredCode = 'scp_explicit-profile-code-canary';
  await deny('SESSION_HOPPING_DETECTED', () =>
    pair.a('scope_status', { session_token: ignoredCode }),
  );
  const missingPath = '/mcp/p/missing-slug';
  const missingMetadata = await app.fetch(prm(missingPath));
  expect(missingMetadata.status).toBe(200);
  expect(await missingMetadata.json()).toMatchObject({ resource: BASE + missingPath });
  const missing = await access(missingPath);
  await deny('PROFILE_NOT_FOUND', () =>
    call(missing.token, 'scope_status', {}, { path: missingPath }),
  );
  expect(await app.db.$count(workSessions)).toBe(2);

  await exerciseRevocation({ ...pair, ruleId });
  expect((await post(`/api/sessions/${b.id}/rules`, ruleBody(rootC))).status).toBe(200);
  expectDocument(await pair.b('notion_fetch', { id: rootC }), 'Private gamma body');
  expect(await pair.b('notion_fetch', { id: childB })).toEqual(opaque);
  await expectZeroLeak([
    ...Object.values(meta),
    ignoredCode,
    'alpha-profile',
    'beta-profile',
    'missing-slug',
  ]);
});

it('isolates two signed sessions across restart, rotation, hopping and client-binding reset', async () => {
  const [first, second, a, b] = await Promise.all([
    access(),
    access(),
    createSigned(rootA),
    createSigned(rootB),
  ]);
  await deny('SESSION_REQUIRED', () => call(first.token, 'scope_setup'));
  let tokenA = first.token;
  let codeA = a.sessionToken;
  let codeB = b.sessionToken;
  const pair: ScopePair = {
    a: (name, args) => call(tokenA, name, { ...args, session_token: codeA }),
    b: (name, args) => call(first.token, name, { ...args, session_token: codeB }),
    aId: a.id,
    bId: b.id,
  };
  const ruleId = await exerciseScopes({ ...pair, bearer: first.token });

  const hostKey = 'signed-ignored-chatgpt-key';
  const aArgs = () => ({ id: childA, session_token: codeA });
  const bArgs = () => ({ id: childB, session_token: codeB });
  await deny('SESSION_HOPPING_DETECTED', () =>
    call(first.token, 'notion_fetch', aArgs(), {
      meta: { 'openai/session': hostKey },
    }),
  );
  const initialized = await mcpAt(app.fetch, '/mcp', first.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
  });
  expect(initialized.status).toBe(200);
  const transportId = initialized.headers.get('Mcp-Session-Id');
  if (!transportId) throw new Error('Missing MCP session ID');
  expectDocument(await call(first.token, 'notion_fetch', aArgs(), { transportId }), alpha.body);
  await deny(
    'SESSION_HOPPING_DETECTED',
    () => call(first.token, 'notion_fetch', bArgs(), { transportId }),
    b.id,
  );
  await deny('SESSION_HOPPING_DETECTED', () => call(second.token, 'notion_fetch', aArgs()), a.id);

  restart(keyring('new', secondKey, `old:${firstKey}`));
  await deny(
    'SESSION_HOPPING_DETECTED',
    () => call(first.token, 'notion_fetch', bArgs(), { transportId }),
    b.id,
  );
  expectDocument(await call(first.token, 'notion_fetch', aArgs(), { transportId }), alpha.body);
  expectDocument(await pair.b('notion_fetch', { id: childB }), beta.body);

  async function currentCode(sessionId: string, previous: string) {
    const response = await get(`/api/sessions/${sessionId}/token`);
    expect(response.status).toBe(200);
    const { sessionToken } = (await response.json()) as { sessionToken: string };
    expect(sessionToken).toMatch(new RegExp(`^scp_${sessionId}_[0-9a-f]{64}$`));
    expect(sessionToken).not.toBe(previous);
    return sessionToken;
  }

  codeA = await currentCode(a.id, codeA);
  codeB = await currentCode(b.id, codeB);
  if (!mock.lastTokens) throw new Error('Missing refreshed upstream credentials');
  auditCanaries.push(...tokenSecrets(mock.lastTokens));
  const refreshes = mock.counts.refresh;
  // Refresh Notion credentials under the new vault key before retiring the old key.
  now += 121_000;
  expectDocument(await pair.a('notion_fetch', { id: childA }), alpha.body);
  expect(mock.counts.refresh).toBe(refreshes + 1);

  restart(keyring('new', secondKey));
  await deny('INVALID_SESSION_TOKEN', () =>
    call(first.token, 'notion_fetch', { id: childA, session_token: a.sessionToken }),
  );
  expectDocument(await pair.a('notion_fetch', { id: childA }), alpha.body);
  await deny('SESSION_HOPPING_DETECTED', () => call(second.token, 'notion_fetch', aArgs()), a.id);

  const resetPath = `/api/sessions/${a.id}/reset-client`;
  const other = await loginOtherHuman(app);
  expect((await app.fetch(resetPath, human(admin, { csrf: null }))).status).toBe(403);
  expect((await app.fetch(resetPath, human(admin, { bearer: second.token }))).status).toBe(403);
  expect((await app.fetch(resetPath, human(other))).status).toBe(404);
  expect(readSession(a.id)?.externalKey).toBe(`${a.id}:${first.clientId}`);
  expect((await post(resetPath)).status).toBe(200);
  expect(audit().at(-1)).toMatchObject({ sessionId: a.id, reasonCode: 'CLIENT_BINDING_RESET' });
  expect(readSession(a.id)?.externalKey).toBe(a.id);
  tokenA = second.token;
  expectDocument(await pair.a('notion_fetch', { id: childA }), alpha.body);
  expect(readSession(a.id)?.externalKey).toBe(`${a.id}:${second.clientId}`);
  await deny('SESSION_HOPPING_DETECTED', () => call(first.token, 'notion_fetch', aArgs()), a.id);

  await exerciseRevocation({ ...pair, ruleId });
  expect(readSession(a.id)?.externalKey).toBe(a.id);
  const list = await get('/api/sessions');
  expect(list.status).toBe(200);
  expect(await list.json()).toMatchObject({
    sessions: expect.arrayContaining([
      expect.objectContaining({ id: a.id, clientBound: false }),
      expect.objectContaining({ id: b.id, clientBound: true }),
    ]),
  });
  const codes = [a.sessionToken, b.sessionToken, codeA, codeB];
  const upstreamCalls = JSON.stringify(workspace.calls);
  for (const value of ['session_token', ...codes]) expect(upstreamCalls).not.toContain(value);
  await expectZeroLeak([
    ...codes,
    hostKey,
    first.clientId,
    second.clientId,
    other.cookie,
    other.csrfToken,
  ]);
});
