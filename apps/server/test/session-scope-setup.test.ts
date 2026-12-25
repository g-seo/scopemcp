import { randomUUID } from 'node:crypto';
import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { BIND_TICKET_TTL_MS } from '../src/bind.js';
import { hashPassword, sha256Hex } from '../src/security.js';
import {
  BASE,
  json,
  makeApp,
  mcp,
  obtainTokens,
  sessionCookie,
  setupAdmin,
  TOOLS_LIST,
} from './helpers.js';

const { auditLogs, bindTickets, sessionScopeRules, users, workSessions } = schema;
const P1 = '11111111-1111-1111-1111-111111111111';
const P2 = '22222222-2222-2222-2222-222222222222';
const P3 = '33333333-3333-3333-3333-333333333333';
const P4 = '44444444-4444-4444-4444-444444444444';
const A = 'v1.conversation-A';
const B = 'v1.conversation-B';
const meta = (key: unknown) => ({ 'com.anthropic/session': key });
const openaiMeta = (key: unknown) => ({ 'openai/session': key });

type Human = Awaited<ReturnType<typeof setupAdmin>>;
let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let now: number;
let admin: Human;
let accessToken: string;

beforeEach(async () => {
  mock = await startMockNotionUpstream({ http: false });
  now = Date.now();
  app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  admin = await setupAdmin(app.fetch);
  const user = app.db.select().from(users).get();
  if (!user) throw new Error('Missing admin');
  const upstream = mock.issueTokens('seed');
  app.upstream.vault.saveCredentials(
    user.id,
    'notion',
    {
      accessToken: upstream.access_token,
      refreshToken: upstream.refresh_token,
      expiresAt: null,
      scope: null,
      mcpEndpoint: mock.mcpUrl,
      resource: mock.mcpUrl,
      tokenEndpoint: `${mock.url}/token`,
      client: { clientId: 'seed', clientSecret: null, authMethod: 'none' },
    },
    now,
  );
  const { tokens } = await obtainTokens(app.fetch, admin);
  accessToken = tokens.access_token;
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
});

async function secondHuman(): Promise<Human> {
  const email = 'other@example.com';
  const password = 'another strong password';
  app.db
    .insert(users)
    .values({ id: randomUUID(), email, passwordHash: await hashPassword(password), createdAt: now })
    .run();
  const response = await app.fetch('/api/login', json({ email, password }));
  expect(response.status).toBe(200);
  const cookie = sessionCookie(response);
  const session = await app.fetch('/api/session', { headers: { Cookie: cookie } });
  expect(session.status).toBe(200);
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  return { cookie, csrfToken };
}

type ToolResult = {
  isError: boolean;
  content: [{ text: string }];
  structuredContent: { setupUrl: string; expiresAt: number; session: { rules: unknown[] } };
};

async function callTool(name: string, metadata?: unknown, args?: unknown) {
  const response = await mcp(
    app.fetch,
    accessToken,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, _meta: metadata, arguments: args },
    },
    { 'Mcp-Session-Id': A },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function setup(key: string, metadata: Record<string, unknown> = meta(key)) {
  const result = await callTool('scope_setup', metadata);
  expect(result.isError).toBe(false);
  expect(result.structuredContent.expiresAt).toBe(now + BIND_TICKET_TTL_MS);
  const ticket = new URL(result.structuredContent.setupUrl).searchParams.get('ticket');
  if (!ticket) throw new Error('Missing bind ticket');
  expect(
    app.db
      .select()
      .from(bindTickets)
      .where(eq(bindTickets.ticketHash, sha256Hex(ticket)))
      .get(),
  ).toMatchObject({ externalKey: key, usedAt: null });
  return ticket;
}

function view(human: Human, ticket: string) {
  return app.fetch(`/api/bind?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Cookie: human.cookie },
  });
}

function post(path: string, human: Human, body: object, csrf: string | null = human.csrfToken) {
  const request = json(body);
  const headers = new Headers(request.headers);
  headers.set('Cookie', human.cookie);
  if (csrf !== null) headers.set('X-CSRF-Token', csrf);
  return app.fetch(path, { ...request, headers });
}

function save(human: Human, ticket: string, rules: unknown[], csrf?: string | null) {
  return post('/api/bind', human, { ticket, adapterId: 'notion', rules }, csrf);
}

function snapshot() {
  return {
    sessions: app.db.select().from(workSessions).all(),
    rules: app.db.select().from(sessionScopeRules).all(),
    tickets: app.db.select().from(bindTickets).all(),
  };
}

function rule(resourceId: string, includeDescendants: boolean, resourceType = 'page') {
  return { selector: { resourceId, resourceType, includeDescendants } };
}

function expected(input: ReturnType<typeof rule>) {
  return {
    ...input,
    adapterId: 'notion',
    selectorType: 'hierarchy',
    actions: ['read'],
    displayLabel: input.selector.resourceId,
  };
}

async function bind(
  key: string,
  rules: ReturnType<typeof rule>[],
  metadata: Record<string, unknown> = meta(key),
) {
  const response = await save(admin, await setup(key, metadata), rules);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, ruleCount: rules.length });
}

async function expectScope(key: string, rules: ReturnType<typeof rule>[], absent: string[]) {
  const status = await callTool('scope_status', meta(key));
  expect(status.structuredContent.session.rules).toEqual(rules.map(expected));
  for (const id of [...absent, key]) expect(status.content[0].text).not.toContain(id);
}

it('isolates two conversations and replaces only the re-bound conversation rules', async () => {
  const rulesA = [rule(P1, true)];
  const rulesB = [rule(P2, false), rule(P3, true)];
  await bind(A, rulesA);
  await bind(B, rulesB);
  await expectScope(A, rulesA, [P2, P3]);
  await expectScope(B, rulesB, [P1]);
  const before = snapshot();
  const sessionB = before.sessions.find((row) => row.externalKey === B);
  const rulesForB = before.rules.filter((row) => row.sessionId === sessionB?.id);

  await bind(A, [rule(P4, false)]);
  await expectScope(A, [rule(P4, false)], [P1, P2, P3]);
  await expectScope(B, rulesB, [P1, P4]);
  const after = snapshot();
  const sessionA = after.sessions.find((row) => row.externalKey === A);
  expect(after.rules.filter((row) => row.sessionId === sessionA?.id)).toHaveLength(1);
  expect(after.sessions.find((row) => row.externalKey === B)).toEqual(sessionB);
  expect(after.rules.filter((row) => row.sessionId === sessionB?.id)).toEqual(rulesForB);
});

it('offers a fresh setup link for unbound, revoked, and empty scopes without invoking Notion', async () => {
  const links = new Set();
  async function needsScope(tool: string, args: object) {
    const calls = mock.counts.toolCalls;
    const denied = await callTool(tool, meta(A), args);
    expect(denied).toMatchObject({
      isError: true,
      structuredContent: {
        error: 'SCOPE_NOT_CONFIGURED',
        setupUrl: expect.stringContaining(`${BASE}/ui/bind?ticket=`),
      },
    });
    const url = new URL(denied.structuredContent.setupUrl);
    expect(url.pathname).toBe('/ui/bind');
    expect(links.has(url.href)).toBe(false);
    links.add(url.href);
    const response = await view(admin, url.searchParams.get('ticket') ?? '');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).not.toContain(A);
    expect(mock.counts.toolCalls).toBe(calls);
  }

  expect((await callTool('scope_status', meta(A))).structuredContent.session).toEqual({
    binding: 'anthropic_session',
    status: 'unbound',
  });
  await needsScope('notion_fetch', { id: P1 });
  await needsScope('notion_search', { query: 'x' });
  await bind(A, [rule(P1, true)]);
  expect(await callTool('notion_fetch', meta(A), { id: P1 })).toEqual({
    content: [{ type: 'text', text: 'ACCESS_DENIED_OR_NOT_FOUND' }],
    isError: true,
  });
  app.db.update(workSessions).set({ status: 'revoked' }).run();
  app.db.delete(sessionScopeRules).run();
  await needsScope('notion_fetch', { id: P1 });
  app.db.update(workSessions).set({ status: 'active' }).run();
  await needsScope('notion_fetch', { id: P1 });
  app.db.update(workSessions).set({ status: 'revoked' }).run();
  await bind(A, [rule(P2, false)]);
  expect(snapshot().sessions).toMatchObject([{ externalKey: A, status: 'active' }]);
  await expectScope(A, [rule(P2, false)], [P1]);
});

it('rejects expired, consumed, foreign and unknown tickets without modifying rows', async () => {
  const other = await secondHuman();
  async function rejected(human: Human, ticket: string, status: number, error: string) {
    const before = snapshot();
    for (const response of [
      await view(human, ticket),
      await save(human, ticket, [rule(P2, false)]),
    ]) {
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
    expect(snapshot()).toEqual(before);
  }
  const expired = await setup(A);
  now += BIND_TICKET_TTL_MS + 1;
  await rejected(admin, expired, 410, 'ticket_expired');

  const used = await setup(A);
  expect((await save(admin, used, [rule(P1, true)])).status).toBe(200);
  await rejected(admin, used, 410, 'ticket_used');

  const foreign = await setup(B);
  await rejected(other, foreign, 404, 'invalid_ticket');
  await rejected(admin, 'unknown', 404, 'invalid_ticket');
  expect((await save(admin, foreign, [rule(P2, false)])).status).toBe(200);
});

it('fails closed for invalid or absent conversation metadata even with existing scopes', async () => {
  await bind(A, [rule(P1, true)]);
  await bind(B, [rule(P2, false)]);
  const before = snapshot();
  for (const tool of ['scope_status', 'scope_setup', 'notion_fetch']) {
    for (const metadata of [
      undefined,
      {},
      [],
      ...['', '   ', 123, 'x'.repeat(513)].flatMap((key) => [meta(key), openaiMeta(key)]),
    ]) {
      const result = await callTool(tool, metadata, { id: P1, _meta: meta(A) });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: 'SESSION_REQUIRED' },
      });
      expect(result.content[0].text).not.toContain(P1);
      expect(result.content[0].text).not.toContain(P2);
    }
  }
  expect(snapshot()).toEqual(before);
  expect(mock.counts.toolCalls).toBe(0);
});

it('isolates the same external key across Claude and ChatGPT binding kinds', async () => {
  const cases = [
    { metadata: meta(A), binding: 'anthropic_session', label: 'Claude conversation', root: P1 },
    { metadata: openaiMeta(A), binding: 'openai_session', label: 'ChatGPT conversation', root: P2 },
  ];
  for (const { metadata, root } of cases) await bind(A, [rule(root, true)], metadata);
  expect(snapshot().sessions).toHaveLength(2);
  for (const { metadata, binding, label, root } of cases) {
    expect(snapshot().sessions).toContainEqual(
      expect.objectContaining({ externalKey: A, bindingKind: binding, label }),
    );
    const status = await callTool('scope_status', metadata);
    expect(status.structuredContent.session).toMatchObject({
      binding,
      label,
      rules: [expected(rule(root, true))],
    });
    expect(status.content[0].text).not.toContain(A);
  }
});

it('audits ambiguous metadata without creating tickets or calling Notion', async () => {
  await bind(A, [rule(P1, true)]);
  const before = snapshot();
  for (const name of ['scope_status', 'scope_setup', 'notion_fetch']) {
    for (const value of [A, '']) {
      const result = await callTool(name, { ...meta(A), ...openaiMeta(value) }, { id: P1 });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: 'AMBIGUOUS_SESSION_META' },
      });
    }
  }
  expect(snapshot()).toEqual(before);
  expect(mock.counts.toolCalls).toBe(0);
  const denied = app.db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.reasonCode, 'AMBIGUOUS_SESSION_META'))
    .all();
  expect(denied).toHaveLength(6);
  for (const row of denied) expect(row).toMatchObject({ decision: 'DENY', sessionId: null });
});

it('requires CSRF and persists only validated hierarchy selectors with read access', async () => {
  const ticket = await setup(A);
  const before = snapshot();
  const first = rule(P1, true);
  const second = rule(P2, false, 'database');
  expect((await save(admin, ticket, [first], null)).status).toBe(403);
  expect((await save(admin, ticket, [first], 'wrong')).status).toBe(403);
  for (const rules of [
    [rule('not-a-uuid', true)],
    [rule(P1, true, 'block')],
    [{ selector: { ...first.selector, foo: 1 } }],
    [{ selector: { resourceId: P1, resourceType: 'page' } }],
    [{ selector: { ...first.selector, includeDescendants: 'yes' } }],
    [{ ...first, displayLabel: null }],
    [first, first],
    [],
    [null],
  ]) {
    expect((await save(admin, ticket, rules)).status).toBe(400);
  }
  expect(snapshot()).toEqual(before);
  expect((await save(admin, ticket, [first, second])).status).toBe(200);
  const saved = snapshot();
  expect(saved.sessions).toMatchObject([{ externalKey: A, status: 'active' }]);
  expect(saved.rules).toMatchObject(
    [first, second].map((item) => ({ ...expected(item), addedVia: 'initial_bind' })),
  );
  expect(saved.tickets).toMatchObject([{ usedAt: now }]);
});

it('browses direct children through the authenticated bind API and rejects used tickets', async () => {
  mock.toolResult = (name, args) => {
    if (name !== 'notion-fetch' || JSON.stringify(args) !== JSON.stringify({ id: P1 })) {
      throw new Error('Unexpected upstream call');
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            title: 'Root',
            metadata: { type: 'page' },
            text: `<page><content><page url="https://www.notion.so/${P2}">Child</page></content></page>`,
          }),
        },
      ],
    };
  };
  const ticket = await setup(A);
  const body = { ticket, adapterId: 'notion', url: `https://www.notion.so/${P1}` };
  expect((await post('/api/bind/browse', admin, body, null)).status).toBe(403);
  expect((await post('/api/bind/browse', admin, { ...body, url: 'invalid' })).status).toBe(400);
  expect(mock.counts.toolCalls).toBe(0);
  const response = await post('/api/bind/browse', admin, body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    root: { resourceId: P1, resourceType: 'page', title: 'Root', hasChildren: true },
    children: [{ resourceId: P2, resourceType: 'page', title: 'Child', hasChildren: true }],
  });
  expect((await save(admin, ticket, [rule(P1, true)])).status).toBe(200);
  expect((await post('/api/bind/browse', admin, body)).status).toBe(410);
  expect(mock.counts.toolCalls).toBe(1);
});

it('cleans up expired tickets on issuance and retains unexpired used tickets', async () => {
  const unused = await setup(A);
  const used = await setup(A);
  expect((await save(admin, used, [rule(P1, true)])).status).toBe(200);
  now += BIND_TICKET_TTL_MS;
  const fresh = await setup(A);
  expect((await save(admin, fresh, [rule(P1, true)])).status).toBe(200);
  await setup(B);
  const hashes = snapshot().tickets.map(({ ticketHash }) => ticketHash);
  expect(hashes).not.toContain(sha256Hex(unused));
  expect(hashes).not.toContain(sha256Hex(used));
  expect(hashes).toContain(sha256Hex(fresh));
  const response = await view(admin, fresh);
  expect(response.status).toBe(410);
  expect(await response.json()).toEqual({ error: 'ticket_used' });
});

it('limits issuance per conversation across both setup entry points, including used tickets', async () => {
  const used = await setup(A);
  expect((await save(admin, used, [rule(P1, true)])).status).toBe(200);
  const session = snapshot().sessions[0];
  if (!session) throw new Error('Missing bound conversation');
  expect((await post(`/api/sessions/${session.id}/revoke`, admin, {})).status).toBe(200);
  const tickets = new Set([used]);
  for (let i = 1; i < 10; i++) tickets.add(await setup(A));
  expect(tickets.size).toBe(10);
  const before = snapshot().tickets;
  for (const tool of ['scope_setup', 'notion_fetch']) {
    const denied = await callTool(tool, meta(A), { id: P1 });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toEqual({ error: 'RATE_LIMITED' });
  }
  expect(snapshot().tickets).toEqual(before);
  const audit = app.db.select().from(schema.auditLogs).all().slice(-2);
  expect(
    audit.map(({ decision, reasonCode, targetId }) => ({ decision, reasonCode, targetId })),
  ).toEqual(Array(2).fill({ decision: 'DENY', reasonCode: 'RATE_LIMITED', targetId: null }));
  expect(JSON.stringify(audit)).not.toContain(A);
  await setup(B);
  now += BIND_TICKET_TTL_MS;
  await setup(A);
});

it('limits active unused tickets per user and frees a slot when one is consumed', async () => {
  const first = await setup('v1.limit-0');
  for (let i = 1; i < 50; i++) await setup(`v1.limit-${Math.floor(i / 10)}`);
  const before = snapshot().tickets;
  expect(before).toHaveLength(50);
  const denied = await callTool('scope_setup', meta('v1.limit-5'));
  expect(denied.isError).toBe(true);
  expect(denied.structuredContent).toEqual({ error: 'RATE_LIMITED' });
  expect(snapshot().tickets).toEqual(before);
  expect((await save(admin, first, [rule(P1, true)])).status).toBe(200);
  await setup('v1.limit-5');
});

it('advertises optional signed session codes and guides clients without a session to the Control Plane', async () => {
  const response = await mcp(app.fetch, accessToken, TOOLS_LIST);
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as {
    result: { tools: { inputSchema: { properties: object; required?: string[] } }[] };
  };
  expect(result.tools).toHaveLength(6);
  for (const { inputSchema } of result.tools) {
    expect(inputSchema.properties).toHaveProperty('session_token.type', 'string');
    expect(inputSchema.required ?? []).not.toContain('session_token');
  }
  const missing = await callTool('notion_fetch', undefined, { id: P1 });
  expect(missing).toMatchObject({
    isError: true,
    structuredContent: { error: 'SESSION_REQUIRED', manageUrl: `${BASE}/ui/sessions` },
  });
  expect(missing.content[0].text).toContain('session_token');
  expect(missing.content[0].text).toContain('/mcp/p/');
  expect(await app.db.$count(bindTickets)).toBe(0);
});
