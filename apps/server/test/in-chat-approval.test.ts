import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { APPROVAL_CARD_SCRIPT, APPROVAL_CARD_URI } from '../src/approval-card.js';
import { APPROVAL_CARD_META_KEY, CLIENT_CAPABILITIES_META_KEY } from '../src/mcp-extensions.js';
import {
  BASE,
  human,
  loginOtherHuman,
  makeApp,
  mcpAt,
  seedNotion,
  setupAdmin,
  tokensFor,
} from './helpers.js';
import { expectMcpSchema } from './support/mcp-schema.js';

const URL_CAPS = { elicitation: { url: {} } };
const UI_CAPS = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
};
const CLAUDE = { 'com.anthropic/session': 'claude-conversation' };
const CHATGPT = { 'openai/session': 'chatgpt-conversation' };
const ROOT = fixtureId(1);
const EXTRA = fixtureId(2);
const OTHER = fixtureId(3);
const DRIVE_URL = 'https://drive.google.com/file/d/ForeignDriveId/view';
const MASKED = { count: 1, items: [{ adapterId: 'notion', label: '[masked]' }] };
const EXPIRED = {
  content: [{ type: 'text', text: 'EXPIRED: this approval check is no longer available.' }],
  structuredContent: { status: 'expired' },
  isError: false,
  resultType: 'complete',
  _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'scopemcp', version: '0.0.0' } },
};

type Json = Record<string, unknown>;
type ToolResult = {
  resultType: string;
  inputRequests: { scope_approval: { method: string; params: { mode: string; url: string } } };
  requestState: string;
  content: { type: string; text: string }[];
  structuredContent: {
    setupUrl: string;
    approvalUrl: string;
    requestId: string;
    status: string;
    allowed?: unknown;
  };
  _meta?: { [APPROVAL_CARD_META_KEY]?: { statusTicket: string } };
};

let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let owner: ReturnType<typeof setupAdmin>;
let bearer: string;
let now: number;

beforeEach(async () => {
  now = Date.now();
  const workspace = createNotionWorkspace([
    { id: ROOT, type: 'page', title: 'Planning home' },
    { id: EXTRA, type: 'page', title: 'Planning guide', parent: ROOT, body: 'Private snippet' },
    { id: OTHER, type: 'page', title: 'Unrelated title', body: 'Planning body only' },
  ]);
  mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) => workspace.toolResult(name, (args ?? {}) as Json);
  app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  owner = setupAdmin(app);
  seedNotion(app, mock, now);
  bearer = (await tokensFor(app.fetch, owner, `${BASE}/mcp`)).tokens.access_token;
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
  vi.useRealTimers();
});

async function rpc(
  method: string,
  params: Json,
  { path = '/mcp', token = bearer, version = '2026-07-28' } = {},
) {
  const response = await mcpAt(
    app.fetch,
    path,
    token,
    { jsonrpc: '2.0', id: 1, method, params },
    { 'MCP-Protocol-Version': version },
  );
  expect(response.status).toBe(200);
  return response.json();
}

const tool = async (
  name: string,
  params: Json,
  options?: Parameters<typeof rpc>[2],
): Promise<ToolResult> => {
  const envelope = await rpc('tools/call', { name, arguments: {}, ...params }, options);
  expect(envelope).not.toHaveProperty('error');
  return envelope.result;
};

const meta = (binding: Json, caps: Json) => ({ ...binding, [CLIENT_CAPABILITIES_META_KEY]: caps });
const retry = (result: ToolResult, action?: string) => ({
  requestState: result.requestState,
  ...(action && { inputResponses: { scope_approval: { action, content: { approve: true } } } }),
});
const approvalArgs = (id = EXTRA) => ({
  adapterId: 'notion',
  selector: scopeRule(id).selector,
  reason: 'Read planning notes',
});

function elicitedUrl(result: ToolResult) {
  expectMcpSchema('InputRequiredResult', result);
  expect(result).toMatchObject({
    resultType: 'input_required',
    inputRequests: { scope_approval: { method: 'elicitation/create', params: { mode: 'url' } } },
  });
  expect(Object.keys(result.inputRequests)).toEqual(['scope_approval']);
  return new URL(result.inputRequests.scope_approval.params.url);
}

function cardTicket(result: ToolResult) {
  const ticket = result._meta?.[APPROVAL_CARD_META_KEY]?.statusTicket;
  if (!ticket) throw new Error('Missing approval card ticket');
  expect(JSON.stringify([result.content, result.structuredContent])).not.toContain(ticket);
  return ticket;
}

function saveBody(url: URL, label = 'Planning home') {
  return {
    ticket: url.searchParams.get('ticket'),
    rules: [
      { adapterId: 'notion', selector: scopeRule(ROOT, false).selector, displayLabel: label },
    ],
  };
}

function snapshot() {
  return {
    sessions: app.db.select().from(schema.workSessions).all(),
    rules: app.db.select().from(schema.sessionScopeRules).all(),
    approvals: app.db.select().from(schema.approvalRequests).all(),
    tickets: app.db.select().from(schema.bindTickets).all(),
    transports: app.db.select().from(schema.transportSessions).all(),
  };
}

async function bind(binding = CLAUDE) {
  const result = await tool('scope_setup', { _meta: binding });
  const response = await app.fetch(
    '/api/bind',
    human(owner, { body: saveBody(new URL(result.structuredContent.setupUrl)) }),
  );
  expect(response.status).toBe(200);
}

function status(
  ticket: string,
  binding: Json = {},
  options?: Parameters<typeof rpc>[2],
  args: Json = {},
) {
  return tool('scope_setup_status', { arguments: { ticket, ...args }, _meta: binding }, options);
}

it('reuses the bind URL on accept and reports a masked summary only after a same-owner web save', async () => {
  const setup = (fields: Json = {}) =>
    tool('scope_setup', { _meta: meta(CLAUDE, { ...URL_CAPS, ...UI_CAPS }), ...fields });
  const first = await setup();
  const url = elicitedUrl(first);
  expect(url.origin + url.pathname).toBe(`${BASE}/ui/bind`);
  expect([...url.searchParams.keys()]).toEqual(['ticket']);
  const before = snapshot();
  expect(before.tickets).toHaveLength(1);
  expect(before.rules).toHaveLength(0);
  const pending = await setup(retry(first, 'accept'));
  expect(elicitedUrl(pending).href).toBe(url.href);
  expect(snapshot()).toEqual(before);

  const foreign = loginOtherHuman(app);
  expect(
    (await app.fetch(`/api/bind${url.search}`, human(foreign, { method: 'GET' }))).status,
  ).toBe(404);
  expect((await app.fetch('/api/bind', human(foreign, { body: saveBody(url) }))).status).toBe(404);
  expect(
    (await app.fetch('/api/bind', human(owner, { csrf: null, body: saveBody(url) }))).status,
  ).toBe(403);
  expect(
    (await app.fetch('/api/bind', human(undefined, { bearer, body: saveBody(url) }))).status,
  ).toBe(403);
  expect(snapshot()).toEqual(before);

  const fallback = await setup(retry(pending, 'decline'));
  expect(fallback.structuredContent.setupUrl).toBe(url.href);
  const ticket = cardTicket(fallback);
  expect(ticket).not.toBe(url.searchParams.get('ticket'));
  expect((await status(ticket)).structuredContent).toEqual({ status: 'pending' });
  expect(snapshot()).toEqual(before);

  const saved = await app.fetch('/api/bind', human(owner, { body: saveBody(url, DRIVE_URL) }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ ok: true, ruleCount: 1, allowed: MASKED });
  const session = snapshot().sessions[0];
  if (!session) throw new Error('Missing bound session');
  app.db
    .insert(schema.sessionScopeRules)
    .values({
      id: fixtureId(33),
      userId: owner.id,
      sessionId: session.id,
      adapterId: 'gdrive',
      selectorType: 'hierarchy',
      selector: {
        resourceId: 'DormantDriveResource',
        resourceType: 'file',
        includeDescendants: false,
      },
      displayLabel: 'Dormant Drive title',
      actions: ['read'],
      addedVia: 'initial_bind',
      createdAt: now,
    })
    .run();

  const done = await setup(retry(pending, 'accept'));
  expectMcpSchema('CallToolResult', done);
  expect(done.structuredContent).toEqual({ status: 'SAVED', allowed: MASKED });
  expect(done.content[0]?.text).toContain('[masked]');
  expect(done._meta).not.toHaveProperty(APPROVAL_CARD_META_KEY);
  expect((await status(ticket)).structuredContent).toEqual({ status: 'approved', allowed: MASKED });
  expect(snapshot().tickets).toHaveLength(1);
  for (const result of [done, await status(ticket)]) {
    expect(JSON.stringify(result)).not.toMatch(/ForeignDriveId|Dormant Drive title/);
  }
});

it.each(['approve', 'deny'] as const)(
  'reuses the expansion request and completes after the owner chooses to %s',
  async (action) => {
    await bind();
    const expansion = (fields: Json = {}) =>
      tool('scope_request_expansion', {
        arguments: approvalArgs(),
        _meta: meta(CLAUDE, { ...URL_CAPS, ...UI_CAPS }),
        ...fields,
      });
    const first = await expansion();
    const url = elicitedUrl(first);
    expect(url.href).toMatch(new RegExp(`^${BASE}/ui/approvals/[a-f0-9-]{36}$`));
    const before = snapshot();
    expect(before.approvals).toHaveLength(1);
    const pending = await expansion(retry(first, 'accept'));
    expect(elicitedUrl(pending).href).toBe(url.href);
    const fallback = await expansion(retry(pending, 'cancel'));
    const { requestId, approvalUrl } = fallback.structuredContent;
    expect(approvalUrl).toBe(url.href);
    expect(fallback.content[0]?.text).toContain(approvalUrl);
    expect(fallback).not.toHaveProperty('csrfNonce');
    expect(JSON.stringify(fallback)).not.toContain('csrfNonce');
    const ticket = cardTicket(fallback);
    expect(ticket).not.toBe(requestId);
    expect((await status(ticket, CLAUDE)).structuredContent).toEqual({ status: 'pending' });
    expect(snapshot()).toEqual(before);

    const detail = await app.fetch(`/api/approvals/${requestId}`, human(owner, { method: 'GET' }));
    const { csrfNonce } = await detail.json();
    const foreign = loginOtherHuman(app);
    const decision = `/api/approvals/${requestId}/${action}`;
    expect((await app.fetch(decision, human(foreign, { body: { csrfNonce } }))).status).toBe(403);
    expect((await app.fetch(decision, human(owner, { body: { csrfNonce: 'wrong' } }))).status).toBe(
      403,
    );
    expect(snapshot()).toEqual(before);
    const saved = await app.fetch(decision, human(owner, { body: { csrfNonce } }));
    expect(saved.status).toBe(200);
    const summary =
      action === 'approve'
        ? {
            allowed: { count: 1, items: [{ adapterId: 'notion', label: EXTRA }] },
          }
        : {};
    const finalStatus = action === 'approve' ? 'APPROVED' : 'DENIED';
    expect(await saved.json()).toEqual({ ok: true, status: finalStatus, ...summary });
    const result = await expansion(retry(pending, 'accept'));
    expectMcpSchema('CallToolResult', result);
    expect(result.structuredContent).toEqual({ status: finalStatus, requestId, ...summary });
    expect((await status(ticket, CLAUDE)).structuredContent).toEqual({
      status: finalStatus.toLowerCase(),
      ...summary,
    });
    expect(snapshot().approvals).toHaveLength(1);
  },
);

it('masks an existing label when an expansion widens the rule', async () => {
  const setup = await tool('scope_setup', { _meta: CLAUDE });
  const saved = await app.fetch(
    '/api/bind',
    human(owner, {
      body: saveBody(new URL(setup.structuredContent.setupUrl), DRIVE_URL),
    }),
  );
  expect(saved.status).toBe(200);
  const args = { ...approvalArgs(ROOT), selector: scopeRule(ROOT, true).selector };
  const expansion = (fields: Json = {}) =>
    tool('scope_request_expansion', {
      arguments: args,
      _meta: meta(CLAUDE, { ...URL_CAPS, ...UI_CAPS }),
      ...fields,
    });
  const first = await expansion();
  const fallback = await expansion(retry(first, 'decline'));
  const path = `/api/approvals/${fallback.structuredContent.requestId}`;
  const detail = await app.fetch(path, human(owner, { method: 'GET' }));
  const { csrfNonce } = await detail.json();
  const response = await app.fetch(`${path}/approve`, human(owner, { body: { csrfNonce } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, status: 'APPROVED', allowed: MASKED });
  expect((await expansion(retry(first, 'accept'))).structuredContent.allowed).toEqual(MASKED);
  expect((await status(cardTicket(fallback))).structuredContent.allowed).toEqual(MASKED);
});

it('rejects built-in request state reused by another session, user, or tool', async () => {
  const original = await tool('scope_setup', { _meta: meta(CLAUDE, URL_CAPS) });
  const state = retry(original, 'accept');
  const foreign = loginOtherHuman(app);
  const token = (await tokensFor(app.fetch, foreign, `${BASE}/mcp`)).tokens.access_token;
  const before = snapshot();
  const cases = [
    { name: 'scope_setup', binding: CHATGPT, token: bearer },
    { name: 'scope_setup', binding: CLAUDE, token },
    { name: 'scope_request_expansion', binding: CLAUDE, token: bearer },
  ];
  for (const entry of cases) {
    const result = await rpc(
      'tools/call',
      {
        name: entry.name,
        arguments: {},
        _meta: meta(entry.binding, URL_CAPS),
        ...state,
      },
      { token: entry.token },
    );
    expect(result.error).toEqual({ code: -32602, message: 'Invalid request state' });
  }
  expect(snapshot()).toEqual(before);
});

it.each([
  { binding: CLAUDE, caps: URL_CAPS, action: 'decline', hasCard: false },
  { binding: CLAUDE, caps: { ...URL_CAPS, ...UI_CAPS }, action: 'cancel', hasCard: true },
  { binding: CHATGPT, caps: { ...URL_CAPS, ...UI_CAPS }, action: 'decline', hasCard: true },
  { binding: CHATGPT, caps: UI_CAPS, action: undefined, hasCard: true },
  { binding: CLAUDE, caps: { ...URL_CAPS, ...UI_CAPS }, action: 'unknown', hasCard: true },
])(
  'returns the complete link fallback for $action and card support $hasCard',
  async ({ binding, caps, action, hasCard }) => {
    const setup = (fields: Json = {}) =>
      tool('scope_setup', { _meta: meta(binding, caps), ...fields });
    const first = await setup();
    const url = action && elicitedUrl(first).href;
    const complete = action ? await setup(retry(first, action)) : first;
    expectMcpSchema('CallToolResult', complete);
    const link = complete.structuredContent.setupUrl;
    expect(complete.content[0]?.text).toBe(
      `Ask the user to open this link within 15 minutes to choose what this conversation may read: ${link}`,
    );
    if (url) expect(link).toBe(url);
    if (hasCard)
      expect((await status(cardTicket(complete), binding)).structuredContent).toEqual({
        status: 'pending',
      });
    else expect(complete._meta).not.toHaveProperty(APPROVAL_CARD_META_KEY);
    expect(snapshot().tickets).toHaveLength(1);
  },
);

it('keeps the legacy fallback shape even if it declares UI and elicitation', async () => {
  const legacy = await tool(
    'scope_setup',
    { _meta: meta(CLAUDE, { ...UI_CAPS, ...URL_CAPS }) },
    { version: '2025-06-18' },
  );
  expect(Object.keys(legacy).sort()).toEqual(['content', 'isError', 'structuredContent']);
  expect(Object.keys(legacy.structuredContent).sort()).toEqual(['expiresAt', 'setupUrl']);
  expect(legacy.content[0]?.text).toContain(legacy.structuredContent.setupUrl);
});

it('serves the built-in approval resource', async () => {
  const { result } = await rpc('resources/read', { uri: APPROVAL_CARD_URI });
  expectMcpSchema('ReadResourceResult', result);
  expect(result.contents).toEqual([
    {
      uri: APPROVAL_CARD_URI,
      mimeType: 'text/html;profile=mcp-app',
      text: expect.stringContaining('<script type="module">'),
      _meta: { ui: { prefersBorder: true } },
    },
  ]);
});

it('returns one opaque expired result for invalid, foreign, differently bound and expired polls', async () => {
  const result = await tool('scope_setup', { _meta: meta(CHATGPT, UI_CAPS) });
  const ticket = cardTicket(result);
  const foreign = loginOtherHuman(app);
  const otherBearer = (await tokensFor(app.fetch, foreign, `${BASE}/mcp`)).tokens.access_token;
  const before = snapshot();
  expect((await status(ticket, CHATGPT)).structuredContent).toEqual({ status: 'pending' });
  expect(await status(`${ticket}=`, CHATGPT)).toEqual(EXPIRED);
  expect(await status(ticket, CHATGPT, { token: otherBearer })).toEqual(EXPIRED);
  expect(await status(ticket, { 'openai/session': 'different' })).toEqual(EXPIRED);
  expect(await status(ticket)).toEqual(EXPIRED);
  expect(await status(ticket, { ...CLAUDE, ...CHATGPT })).toEqual(EXPIRED);
  expect(await status(ticket, { 'openai/session': null })).toEqual(EXPIRED);
  expect(await status(ticket, CHATGPT, {}, { accept: true })).toEqual(EXPIRED);
  expect(await status(ticket, CHATGPT, {}, { session_token: 'wrong' })).toEqual(EXPIRED);
  now += 15 * 60 * 1000;
  expect(await status(ticket, CHATGPT)).toEqual(EXPIRED);
  expect(snapshot()).toEqual(before);
});

it('preserves exact host bindings even with long keys that expand under JSON encoding', async () => {
  const binding = { 'openai/session': `chatgpt${'\u0001'.repeat(504)}x` };
  const result = await tool('scope_setup', { _meta: meta(binding, UI_CAPS) });
  const ticket = cardTicket(result);
  expect(ticket.length).toBeLessThanOrEqual(2048);
  expect((await status(ticket, binding)).structuredContent.status).toBe('pending');
  expect(
    await status(ticket, { 'openai/session': binding['openai/session'].slice(0, -1) }),
  ).toEqual(EXPIRED);
});

it('requires the exact profile URL or signed session code for those tickets', async () => {
  const rules = { adapterId: 'notion', rules: [scopeRule(ROOT)] };
  const profile = '/mcp/p/planning';
  const profileResult = await app.fetch(
    '/api/profiles',
    human(owner, { body: { slug: 'planning', ...rules } }),
  );
  const signedResult = await app.fetch('/api/signed-sessions', human(owner, { body: rules }));
  const { sessionToken } = await signedResult.json();
  expect(profileResult.status).toBe(201);
  expect(signedResult.status).toBe(201);
  const profileBearer = (await tokensFor(app.fetch, owner, BASE + profile)).tokens.access_token;
  const profileOptions = { path: profile, token: profileBearer };
  const request = (extra: Json = {}, options?: Parameters<typeof rpc>[2]) =>
    tool(
      'scope_request_expansion',
      { _meta: meta({}, UI_CAPS), arguments: { ...approvalArgs(), ...extra } },
      options,
    );
  const profileTicket = cardTicket(await request({}, profileOptions));
  const signedTicket = cardTicket(await request({ session_token: sessionToken }));
  const before = snapshot();
  expect((await status(profileTicket, {}, profileOptions)).structuredContent.status).toBe(
    'pending',
  );
  expect(await status(profileTicket, CHATGPT, profileOptions)).toEqual(EXPIRED);
  expect(await status(profileTicket)).toEqual(EXPIRED);
  expect(
    (await status(signedTicket, {}, {}, { session_token: sessionToken })).structuredContent.status,
  ).toBe('pending');
  expect(await status(signedTicket)).toEqual(EXPIRED);
  expect(await status(signedTicket, CLAUDE, {}, { session_token: sessionToken })).toEqual(EXPIRED);
  expect(snapshot()).toEqual(before);
});

it('searches the Notion workspace through both owner-only scope picker endpoints', async () => {
  const setup = await tool('scope_setup', { _meta: CLAUDE });
  const { ticket } = saveBody(new URL(setup.structuredContent.setupUrl));
  const body = { query: 'Planning', adapterId: 'notion' };
  const results = {
    results: [
      { title: 'Planning home', resourceId: ROOT, resourceType: 'page', hasChildren: true },
      { title: 'Planning guide', resourceId: EXTRA, resourceType: 'page', hasChildren: true },
    ],
  };
  for (const [path, data] of [
    ['/api/bind/search', { ...body, ticket }],
    ['/api/sessions/search', body],
  ] as const) {
    const response = await app.fetch(path, human(owner, { body: data }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(results);
    expect((await app.fetch(path, human(owner, { csrf: null, body: data }))).status).toBe(403);
    expect((await app.fetch(path, human(owner, { body: { ...data, query: ' ' } }))).status).toBe(
      400,
    );
  }
  expect(
    (
      await app.fetch(
        '/api/bind/search',
        human(loginOtherHuman(app), { body: { ...body, ticket } }),
      )
    ).status,
  ).toBe(404);
});

class Element {
  private text = '';
  children: Element[] = [];
  addEventListener = vi.fn();
  constructor(readonly tag: string) {}
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join(' ');
  }
  appendChild(element: Element) {
    this.children.push(element);
  }
}

function approvalCard() {
  vi.useFakeTimers();
  const parent = { postMessage: vi.fn() };
  const addEventListener = vi.fn();
  const element = new Element('main');
  const win = {
    parent,
    addEventListener,
    setTimeout,
    clearTimeout,
    document: { getElementById: () => element, createElement: (tag: string) => new Element(tag) },
  };
  const start = new Function(`${APPROVAL_CARD_SCRIPT}\nreturn startApprovalCard;`)();
  start(win, { pollMs: 10 });
  const receive = (message: Json, source: object = parent) =>
    addEventListener.mock.calls[0]?.[1]({ source, data: { jsonrpc: '2.0', ...message } });
  const sent = (method: string) =>
    parent.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.method === method);
  receive({ id: 1, result: {} });
  expect(sent('ui/initialize')).toHaveLength(1);
  expect(sent('ui/notifications/initialized')).toHaveLength(1);
  return { receive, sent, element };
}

describe('approval card', () => {
  it('opens the link, retries pending and failed polls, and asks the chat to continue once', () => {
    const { receive, sent, element } = approvalCard();
    const waiting = {
      structuredContent: { setupUrl: `${BASE}/ui/bind?ticket=bind-token` },
      _meta: { [APPROVAL_CARD_META_KEY]: { statusTicket: 'status-token' } },
    };
    receive({ method: 'ui/notifications/tool-result', params: waiting }, {});
    vi.advanceTimersByTime(10);
    expect(sent('tools/call')).toHaveLength(0);

    receive({ method: 'ui/notifications/tool-result', params: waiting });
    const button = element.children.find(({ tag }) => tag === 'button');
    expect(button?.textContent).toBe('Open ScopeMCP');
    button?.addEventListener.mock.calls[0]?.[1]();
    expect(sent('ui/open-link')[0]?.params).toEqual({ url: waiting.structuredContent.setupUrl });
    vi.advanceTimersByTime(10);
    expect(sent('tools/call')[0]?.params).toEqual({
      name: 'scope_setup_status',
      arguments: { ticket: 'status-token' },
    });
    receive({
      id: sent('tools/call')[0]?.id,
      result: { structuredContent: { status: 'pending' } },
    });
    vi.advanceTimersByTime(10);
    receive({ id: sent('tools/call')[1]?.id, error: { code: -32603, message: 'Temporary error' } });
    vi.advanceTimersByTime(10);
    const approved = {
      id: sent('tools/call')[2]?.id,
      result: { structuredContent: { status: 'approved', allowed: MASKED } },
    };
    receive(approved);
    receive(approved);
    receive({ method: 'ui/notifications/tool-result', params: waiting });
    vi.advanceTimersByTime(100);
    expect(element.textContent).toContain('[masked] (Notion)');
    expect(sent('tools/call')).toHaveLength(3);
    expect(sent('ui/message')).toHaveLength(1);
    expect(sent('ui/message')[0]?.params).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'I finished the ScopeMCP approval. Please continue.' }],
    });
  });

  it.each(['denied', 'expired'])('stops polling when %s', (status) => {
    const { receive, sent, element } = approvalCard();
    receive({
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: { approvalUrl: `${BASE}/ui/approvals/request` },
        _meta: { [APPROVAL_CARD_META_KEY]: { statusTicket: 'status-token' } },
      },
    });
    vi.advanceTimersByTime(10);
    receive({ id: sent('tools/call')[0]?.id, result: { structuredContent: { status } } });
    vi.advanceTimersByTime(100);
    expect(sent('tools/call')).toHaveLength(1);
    expect(sent('ui/message')).toHaveLength(0);
    expect(element.textContent).toContain(
      status === 'denied' ? 'request was denied' : 'no longer available',
    );
  });

  it.each(['SAVED', 'APPROVED'])(
    'renders the %s result without polling or continuing again',
    (status) => {
      const { receive, sent, element } = approvalCard();
      receive({
        method: 'ui/notifications/tool-result',
        params: { structuredContent: { status, allowed: MASKED } },
      });
      vi.advanceTimersByTime(100);
      expect(element.textContent).toContain('[masked] (Notion)');
      expect(sent('tools/call')).toHaveLength(0);
      expect(sent('ui/message')).toHaveLength(0);
    },
  );
});
