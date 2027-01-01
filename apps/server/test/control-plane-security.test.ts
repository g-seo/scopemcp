import { schema } from '@scopemcp/core';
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
  conversationCall,
  human,
  loginOtherHuman,
  makeApp,
  obtainTokens,
  seedNotion,
  setupAdmin,
} from './helpers.js';

const A = 'v1.security-conversation';
const root = fixtureId(1);
const target = fixtureId(2);
const valid = {
  adapterId: 'notion',
  selector: scopeRule(target, false).selector,
  reason: '  Request reason  ',
};
const ttl = 120_000;
let now: number;
let app: ReturnType<typeof makeApp>;
let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let accessToken: string;

beforeEach(async () => {
  now = Date.now();
  mock = await startMockNotionUpstream({ http: false });
  const workspace = createNotionWorkspace([
    { id: root, type: 'page', title: 'Root' },
    { id: target, type: 'page', title: 'Target' },
  ]);
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  app = makeApp({
    approvalTtlMs: ttl,
    clock: () => now,
    notionMcpUrl: mock.mcpUrl,
    fetch: mock.fetch,
  });
  admin = await setupAdmin(app);
  seedNotion(app, mock, now);
  accessToken = (await obtainTokens(app.fetch, admin)).tokens.access_token;
  await bindConversation(app.fetch, accessToken, admin, A, scopeRule(root, true).selector);
});

afterEach(async () => {
  app.db.$client.close();
  await mock.close();
});

function approvalRow() {
  const row = app.db.select().from(schema.approvalRequests).get();
  if (!row) throw new Error('Expected approval request');
  return row;
}

function scopeRows() {
  return app.db.select().from(schema.sessionScopeRules).all();
}

async function requestExpansion() {
  const response = await conversationCall(
    app.fetch,
    accessToken,
    A,
    'scope_request_expansion',
    valid,
  );
  expect(response.result.isError).toBe(false);
  return { ...response, row: approvalRow() };
}

async function checkedRequest(path: string, request: RequestInit, status: number) {
  const response = await app.fetch(path, request);
  expect(response.status, path).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response;
}

it('returns only a pending status, request ID and approval URL to MCP', async () => {
  const previous = scopeRows();
  const { row, result, text } = await requestExpansion();
  expect(result.structuredContent).toEqual({
    status: 'PENDING_USER_APPROVAL',
    requestId: row.id,
    approvalUrl: `${BASE}/ui/approvals/${row.id}`,
  });
  expect(text).not.toContain('csrfNonce');
  expect(text).not.toContain(row.csrfNonce);
  expect(text).not.toContain(valid.reason.trim());
  expect(row).toMatchObject({
    kind: 'scope_expansion',
    status: 'PENDING',
    expiresAt: now + ttl,
    reason: valid.reason.trim(),
    decidedAt: null,
  });
  expect(scopeRows()).toEqual(previous);
});

it('rejects invalid selectors, arguments and missing or inactive conversations before upstream calls', async () => {
  const calls = mock.counts.toolCalls;
  const { reason: _reason, ...withoutReason } = valid;
  for (const [conversation, args, error] of [
    ...[
      withoutReason,
      { ...valid, reason: ' ' },
      { ...valid, reason: 'a'.repeat(501) },
      { ...valid, selector: { ...valid.selector, resourceId: 'invalid' } },
      { ...valid, selector: { ...valid.selector, resourceType: 'invalid' } },
      { ...valid, extra: true },
      { ...valid, adapterId: 'unknown' },
    ].map((input) => [A, input, 'INVALID_REQUEST'] as const),
    ['v1.unbound', valid, 'SCOPE_NOT_CONFIGURED'],
    [undefined, valid, 'SESSION_REQUIRED'],
  ] as const) {
    const { result } = await conversationCall(
      app.fetch,
      accessToken,
      conversation,
      'scope_request_expansion',
      args,
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error).toBe(error);
  }
  const session = app.db.select().from(schema.workSessions).get();
  if (!session) throw new Error('Missing bound conversation');
  await checkedRequest(`/api/sessions/${session.id}/revoke`, human(admin), 200);
  const { result } = await conversationCall(
    app.fetch,
    accessToken,
    A,
    'scope_request_expansion',
    valid,
  );
  expect(result.structuredContent?.error).toBe('SCOPE_NOT_CONFIGURED');
  expect(app.db.select().from(schema.approvalRequests).all()).toEqual([]);
  expect(mock.counts.toolCalls).toBe(calls);
});

it.each(['approve', 'deny'])(
  'requires an owner cookie, CSRF token and approval nonce to %s',
  async (action) => {
    const { row } = await requestExpansion();
    const other = await loginOtherHuman(app);
    const body = { csrfNonce: row.csrfNonce };
    const path = `/api/approvals/${row.id}/${action}`;
    const previous = scopeRows();
    for (const [status, request] of [
      [403, human(undefined, { bearer: accessToken, body })],
      [403, human(admin, { bearer: accessToken, body })],
      [403, human(other, { body })],
      [403, human(admin, { csrf: null, body })],
      [403, human(admin, { csrf: 'forged', body })],
      [403, human(admin)],
      [403, human(admin, { body: { csrfNonce: 'forged' } })],
      [401, human(undefined, { body })],
    ] as const) {
      await checkedRequest(path, request, status);
      expect(approvalRow()).toEqual(row);
      expect(scopeRows()).toEqual(previous);
    }
  },
);

it('limits the pending list and nonce to the owning human and closes expired requests', async () => {
  const { row } = await requestExpansion();
  const other = await loginOtherHuman(app);
  const list = '/api/approvals';
  const detail = `${list}/${row.id}`;
  for (const path of [list, detail]) {
    await checkedRequest(path, human(admin, { method: 'GET', bearer: accessToken }), 403);
    await checkedRequest(path, human(undefined, { method: 'GET' }), 401);
  }
  await checkedRequest(detail, human(other, { method: 'GET' }), 403);
  expect(await (await checkedRequest(list, human(other, { method: 'GET' }), 200)).json()).toEqual({
    approvals: [],
  });
  const listing = await (await checkedRequest(list, human(admin, { method: 'GET' }), 200)).text();
  expect(listing).toContain(row.id);
  expect(listing).not.toContain(row.csrfNonce);
  const approval = await (
    await checkedRequest(detail, human(admin, { method: 'GET' }), 200)
  ).json();
  expect(approval).toMatchObject({ csrfNonce: row.csrfNonce });
  now += ttl;
  expect(await (await checkedRequest(list, human(admin, { method: 'GET' }), 200)).json()).toEqual({
    approvals: [],
  });
  expect(
    await (await checkedRequest(detail, human(admin, { method: 'GET' }), 200)).text(),
  ).not.toContain(row.csrfNonce);
  const previous = scopeRows();
  const decide = human(admin, { body: { csrfNonce: row.csrfNonce } });
  await checkedRequest(`${detail}/approve`, decide, 410);
  expect(approvalRow()).toMatchObject({ status: 'EXPIRED', decidedAt: now });
  await checkedRequest(`${detail}/approve`, decide, 409);
  expect(scopeRows()).toEqual(previous);
});

it('protects session listing, revocation and audit with owner isolation', async () => {
  const { row } = await requestExpansion();
  const other = await loginOtherHuman(app);
  const previous = scopeRows();
  const [rule] = previous;
  if (!rule) throw new Error('Expected a scope rule');
  const sessions = '/api/sessions';
  const list = await checkedRequest(sessions, human(admin, { method: 'GET' }), 200);
  expect(await list.text()).not.toContain(A);
  for (const [path, key] of [
    [sessions, 'sessions'],
    ['/api/audit', 'entries'],
  ] as const) {
    await checkedRequest(path, human(admin, { method: 'GET', bearer: accessToken }), 403);
    await checkedRequest(path, human(undefined, { method: 'GET' }), 401);
    expect(await (await checkedRequest(path, human(other, { method: 'GET' }), 200)).json()).toEqual(
      { [key]: [] },
    );
  }
  for (const path of [
    `${sessions}/${row.sessionId}/rules/${rule.id}/revoke`,
    `${sessions}/${row.sessionId}/revoke`,
  ]) {
    await checkedRequest(path, human(admin, { bearer: accessToken }), 403);
    await checkedRequest(path, human(undefined), 401);
    await checkedRequest(path, human(admin, { csrf: null }), 403);
    await checkedRequest(path, human(admin, { csrf: 'forged' }), 403);
    await checkedRequest(path, human(other), 404);
  }
  expect(scopeRows()).toEqual(previous);
  expect(approvalRow()).toEqual(row);
  expect(app.db.select().from(schema.workSessions).get()?.status).toBe('active');
});

function callExpansion(conversation: string, resourceId: string, includeDescendants: boolean) {
  return conversationCall(app.fetch, accessToken, conversation, 'scope_request_expansion', {
    ...valid,
    selector: scopeRule(resourceId, includeDescendants).selector,
  });
}

function approvals() {
  return app.db.select().from(schema.approvalRequests).all();
}

async function requestSelector(conversation: string, includeDescendants: boolean) {
  const { result } = await callExpansion(conversation, target, includeDescendants);
  expect(result.isError).toBe(false);
  expect(result.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
  const row = approvals().find(({ id }) => id === result.structuredContent?.requestId);
  if (!row) throw new Error('Expected approval request');
  return row;
}

function approveSelector(row: typeof schema.approvalRequests.$inferSelect, status: number) {
  return checkedRequest(
    `/api/approvals/${row.id}/approve`,
    human(admin, { body: { csrfNonce: row.csrfNonce } }),
    status,
  );
}

async function expectAlreadyAllowed(resourceId: string, includeDescendants: boolean) {
  const { result } = await callExpansion(A, resourceId, includeDescendants);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toEqual({ error: 'ALREADY_ALLOWED' });
}

it('rejects covered expansion requests without inserting a pending row', async () => {
  const before = scopeRows();
  await expectAlreadyAllowed(root, true);
  await expectAlreadyAllowed(root, false);
  expect(approvals()).toEqual([]);
  expect(scopeRows()).toEqual(before);
  expect(app.db.select().from(schema.auditLogs).all()).toContainEqual(
    expect.objectContaining({ decision: 'DENY', reasonCode: 'ALREADY_ALLOWED' }),
  );
});

it('upgrades includeDescendants from false to true in place', async () => {
  await approveSelector(await requestSelector(A, false), 200);
  const before = scopeRows();
  expect(before).toHaveLength(2);
  const existing = before.find(({ selector }) => selector.resourceId === target);
  if (!existing) throw new Error('Expected an approved rule');
  await expectAlreadyAllowed(target, false);
  const response = await approveSelector(await requestSelector(A, true), 200);
  expect(await response.json()).toEqual({
    ok: true,
    status: 'APPROVED',
    allowed: expect.any(Object),
  });
  expect(scopeRows()).toHaveLength(2);
  expect(scopeRows().find(({ id }) => id === existing.id)).toEqual({
    ...existing,
    selector: { ...existing.selector, includeDescendants: true },
  });
  await expectAlreadyAllowed(target, false);
  await expectAlreadyAllowed(target, true);
  expect(approvals()).toHaveLength(2);
});

it('expires stale pending requests that became covered', async () => {
  const stale = await requestSelector(A, false);
  await approveSelector(await requestSelector(A, true), 200);
  const before = scopeRows();
  now += 1;
  const response = await approveSelector(stale, 409);
  expect(await response.json()).toEqual({ error: 'already_allowed' });
  expect(approvals().find(({ id }) => id === stale.id)).toMatchObject({
    status: 'EXPIRED',
    decidedAt: now,
  });
  expect(scopeRows()).toEqual(before);
  expect(await (await approveSelector(stale, 409)).json()).toEqual({ error: 'approval_closed' });
});

it('expires pending approvals only for the re-bound conversation', async () => {
  const b = 'v1.security-other-conversation';
  await bindConversation(app.fetch, accessToken, admin, b, scopeRule(root, true).selector);
  const stale = await requestSelector(A, false);
  const other = await requestSelector(b, false);
  now += 1;
  await bindConversation(app.fetch, accessToken, admin, A, scopeRule(root, true).selector);
  expect(approvals().find(({ id }) => id === stale.id)).toMatchObject({
    status: 'EXPIRED',
    decidedAt: now,
  });
  expect(await (await approveSelector(stale, 409)).json()).toEqual({ error: 'approval_closed' });
  expect(approvals().find(({ id }) => id === other.id)).toEqual(other);
});
