import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPAQUE_ERROR_TEXT, schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  bindConversation,
  conversationCall,
  human,
  loginOtherHuman,
  makeApp,
  mcp,
  obtainTokens,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
} from './helpers.js';

const A = 'v1.conversation-canary-alpha';
const B = 'v1.conversation-canary-beta';
const query = 'private-search-canary';
const reason = 'Private expansion reason canary';
const rootA = fixtureId(1);
const childA = fixtureId(2);
const rootB = fixtureId(3);
const childB = fixtureId(4);
const rootC = fixtureId(5);
const rootD = fixtureId(6);
const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };
const documents = [
  { id: rootA, title: 'Root alpha canary' },
  {
    id: childA,
    title: 'Child alpha canary',
    parent: rootA,
    body: 'Private alpha body',
    highlight: `${query} Private alpha snippet`,
  },
  { id: rootB, title: 'Root beta canary' },
  {
    id: childB,
    title: 'Child beta canary',
    parent: rootB,
    body: 'Private beta body',
    highlight: `${query} Private beta snippet`,
  },
  { id: rootC, title: 'Expansion gamma canary', body: 'Private gamma body' },
  { id: rootD, title: 'Expansion delta canary', body: 'Private delta body' },
] as const;

it('isolates two conversations through scope setup, expansion, revocation, re-binding and audit', async () => {
  const now = Date.now();
  const workspace = createNotionWorkspace(documents.map((doc) => ({ ...doc, type: 'page' })));
  const mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  const app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  try {
    const admin = await setupAdmin(app);
    const { seeded, userId } = seedNotion(app, mock, now);
    const { tokens } = await obtainTokens(app.fetch, admin);
    const token = tokens.access_token;
    const call = (conversation: string, tool: string, args?: object) =>
      conversationCall(app.fetch, token, conversation, tool, args);
    const fetchPage = (conversation: string, id: string) =>
      call(conversation, 'notion_fetch', { id });
    const sessions = schema.workSessions;
    const session = (id: string) => app.db.select().from(sessions).where(eq(sessions.id, id)).get();
    const rules = (id: string) =>
      app.db
        .select()
        .from(schema.sessionScopeRules)
        .where(eq(schema.sessionScopeRules.sessionId, id))
        .all();
    const approvals = schema.approvalRequests;
    const request = (id: string) =>
      app.db.select().from(approvals).where(eq(approvals.id, id)).get();
    async function expand(target: string) {
      const { result } = await call(A, 'scope_request_expansion', {
        adapterId: 'notion',
        selector: scopeRule(target, false).selector,
        reason,
      });
      expect(result.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
      const id = result.structuredContent?.requestId;
      if (!id) throw new Error('Missing approval request ID');
      const path = `/api/approvals/${id}`;
      const detail = await app.fetch(path, human(admin, { method: 'GET' }));
      expect(detail.status).toBe(200);
      const data = (await detail.json()) as { csrfNonce: string; session: { id: string } };
      expect(data.csrfNonce).toBeTruthy();
      return { id, path, ...data };
    }

    const listed = await mcp(app.fetch, token, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'scope_request_expansion' }),
        ]),
      },
    });
    const originalTicket = await bindConversation(
      app.fetch,
      token,
      admin,
      A,
      scopeRule(rootA, true).selector,
    );
    await bindConversation(app.fetch, token, admin, B, scopeRule(rootB, true).selector);
    const a = app.db.select().from(sessions).where(eq(sessions.externalKey, A)).get();
    const b = app.db.select().from(sessions).where(eq(sessions.externalKey, B)).get();
    if (!a || !b) throw new Error('Expected two bound conversations');
    const bSnapshot = { session: b, rules: rules(b.id) };

    expect((await fetchPage(A, childA)).result.isError).toBe(false);
    expect((await fetchPage(B, childB)).result.isError).toBe(false);
    expect((await fetchPage(A, childB)).result).toEqual(opaque);
    expect((await fetchPage(B, childA)).result).toEqual(opaque);
    workspace.searchLeaks.push(childA, childB);
    const search = await call(A, 'notion_search', { query });
    expect(search.result.isError).toBe(false);
    expect(search.text).toContain('Private alpha snippet');
    expect(search.text).not.toContain('Private beta snippet');
    expect((await fetchPage(A, rootC)).result).toEqual(opaque);

    const expansion = await expand(rootC);
    expect(expansion.session.id).toBe(a.id);
    const decision = { csrfNonce: expansion.csrfNonce };
    const selfApproval = await app.fetch(
      `${expansion.path}/approve`,
      human(undefined, { bearer: token, body: decision }),
    );
    expect(selfApproval.status).toBe(403);
    expect(request(expansion.id)?.status).toBe('PENDING');
    expect(rules(a.id)).toHaveLength(1);
    const approved = await app.fetch(`${expansion.path}/approve`, human(admin, { body: decision }));
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({
      ok: true,
      status: 'APPROVED',
      allowed: expect.any(Object),
    });
    expect(request(expansion.id)?.status).toBe('APPROVED');
    expect(
      (await app.fetch(`${expansion.path}/approve`, human(admin, { body: decision }))).status,
    ).toBe(409);
    expect(rules(a.id)).toHaveLength(2);
    const added = rules(a.id).find((rule) => rule.addedVia === 'expansion_approval');
    expect(added).toMatchObject({
      sessionId: a.id,
      userId,
      actions: ['read'],
      selector: scopeRule(rootC, false).selector,
    });
    if (!added) throw new Error('Missing approved rule');
    expect(rules(b.id)).toEqual(bSnapshot.rules);
    const approvedFetch = await fetchPage(A, rootC);
    expect(approvedFetch.result.isError).toBe(false);
    expect(approvedFetch.text).toContain('Expansion gamma canary');
    expect((await fetchPage(B, rootC)).result).toEqual(opaque);

    const denied = await expand(rootD);
    const deniedResponse = await app.fetch(
      `${denied.path}/deny`,
      human(admin, { body: { csrfNonce: denied.csrfNonce } }),
    );
    expect(deniedResponse.status).toBe(200);
    expect(request(denied.id)?.status).toBe('DENIED');
    expect(rules(a.id).some((rule) => rule.selector.resourceId === rootD)).toBe(false);
    expect((await fetchPage(A, rootD)).result).toEqual(opaque);

    const revoke = `/api/sessions/${a.id}`;
    expect((await app.fetch(`${revoke}/rules/${added.id}/revoke`, human(admin))).status).toBe(200);
    expect((await fetchPage(A, rootC)).result).toEqual(opaque);
    expect((await fetchPage(A, childA)).result.isError).toBe(false);
    const stale = await expand(rootC);
    expect((await app.fetch(`${revoke}/revoke`, human(admin))).status).toBe(200);
    expect(session(a.id)?.status).toBe('revoked');
    expect(rules(a.id)).toEqual([]);
    expect(request(stale.id)?.status).toBe('EXPIRED');
    const calls = mock.counts.toolCalls;
    const revoked = await fetchPage(A, childA);
    expect(revoked.result.isError).toBe(true);
    expect(revoked.result.structuredContent?.error).toBe('SCOPE_NOT_CONFIGURED');
    expect(mock.counts.toolCalls).toBe(calls);
    expect({ session: session(b.id), rules: rules(b.id) }).toEqual(bSnapshot);
    expect((await fetchPage(B, childB)).result.isError).toBe(false);

    const newTicket = await bindConversation(
      app.fetch,
      token,
      admin,
      A,
      scopeRule(rootD, false).selector,
    );
    expect(newTicket).not.toBe(originalTicket);
    expect(session(a.id)?.status).toBe('active');
    expect(
      (
        await app.fetch(
          `${stale.path}/approve`,
          human(admin, { body: { csrfNonce: stale.csrfNonce } }),
        )
      ).status,
    ).toBe(409);
    expect(rules(a.id).map(({ selector }) => selector)).toEqual([scopeRule(rootD, false).selector]);
    expect((await fetchPage(A, rootD)).result.isError).toBe(false);
    expect((await fetchPage(A, childA)).result).toEqual(opaque);
    expect({ session: session(b.id), rules: rules(b.id) }).toEqual(bSnapshot);

    const audit = app.db.select().from(schema.auditLogs).all();
    const conversationAudit = audit.filter((row) => row.sessionId === a.id);
    const events = [
      ['PENDING', 'EXPANSION_REQUESTED'],
      ['APPROVED', 'HUMAN_APPROVED'],
      ['DENY', 'HUMAN_DENIED'],
      ['REVOKED', 'RULE_REVOKED'],
      ['REVOKED', 'SESSION_REVOKED'],
    ];
    for (const [decision, reasonCode] of events) {
      expect(conversationAudit).toContainEqual(
        expect.objectContaining({
          userId,
          sessionId: a.id,
          decision,
          reasonCode,
        }),
      );
    }
    const apiPath = `/api/audit?sessionId=${a.id}`;
    const ownerRead = human(admin, { method: 'GET' });
    const response = await app.fetch(apiPath, ownerRead);
    expect(response.status).toBe(200);
    const text = await response.text();
    const { entries } = JSON.parse(text) as { entries: typeof conversationAudit };
    expect(entries).toEqual(
      conversationAudit.toReversed().map(({ userId: _owner, ...row }) => row),
    );
    const refreshed = mock.lastTokens;
    expect(mock.counts.refresh).toBe(1);
    if (!refreshed) throw new Error('Missing refreshed upstream credentials');
    const secrets = [
      ...documents.flatMap(({ title, ...doc }) => [
        title,
        ...('body' in doc ? [doc.body] : []),
        ...('highlight' in doc ? [doc.highlight] : []),
      ]),
      'Private alpha snippet',
      'Private beta snippet',
      query,
      reason,
      A,
      B,
      expansion.csrfNonce,
      denied.csrfNonce,
      stale.csrfNonce,
      admin.csrfToken,
      admin.cookie,
      tokens.access_token,
      tokens.refresh_token,
      seeded.access_token,
      seeded.refresh_token,
      refreshed.access_token,
      refreshed.refresh_token,
    ];
    const auditText = JSON.stringify(audit);
    for (const secret of secrets) {
      expect(auditText).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
    for (const [key, value, count] of [
      ['decision', 'REVOKED', 2],
      ['adapterId', 'notion', undefined],
    ] as const) {
      const filtered = await app.fetch(`${apiPath}&${key}=${value}`, ownerRead);
      expect(filtered.status).toBe(200);
      expect(await filtered.json()).toEqual({
        entries: entries.filter((entry) => entry[key] === value),
      });
      if (count !== undefined)
        expect(entries.filter((entry) => entry[key] === value)).toHaveLength(count);
    }
    expect((await app.fetch(`${apiPath}&decision=BOGUS`, ownerRead)).status).toBe(400);
    const other = await loginOtherHuman(app);
    const foreign = await app.fetch(apiPath, human(other, { method: 'GET' }));
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toEqual({ entries: [] });
    expect(
      (await app.fetch(apiPath, human(undefined, { method: 'GET', bearer: token }))).status,
    ).toBe(403);
    expect((await app.fetch(apiPath)).status).toBe(401);
  } finally {
    app.db.$client.close();
    await mock.close();
  }
});

it('clears only the affected conversation capabilities on rule revoke, re-bind and session revoke', async () => {
  const now = Date.now();
  const refA = 'notion-file-block://alpha-caps-canary';
  const refB = 'notion-file-block://beta-caps-canary';
  const workspace = createNotionWorkspace([
    { id: rootA, type: 'page', title: 'Root A' },
    { id: childA, type: 'page', title: 'Child A', parent: rootA, body: refA },
    { id: rootB, type: 'page', title: 'Root B' },
    { id: childB, type: 'page', title: 'Child B', parent: rootB, body: refB },
  ]);
  const mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  const app = makeApp({ clock: () => now, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  try {
    const admin = await setupAdmin(app);
    seedNotion(app, mock, now);
    const {
      tokens: { access_token: token },
    } = await obtainTokens(app.fetch, admin);
    const bind = (conversation: string, root: string) =>
      bindConversation(app.fetch, token, admin, conversation, scopeRule(root, true).selector);
    const fetchPage = async (conversation: string, id: string) => {
      const { result } = await conversationCall(app.fetch, token, conversation, 'notion_fetch', {
        id,
      });
      expect(result.isError).toBe(false);
    };
    await bind(A, rootA);
    await bind(B, rootB);
    const sessions = app.db.select().from(schema.workSessions).all();
    const a = sessions.find(({ externalKey }) => externalKey === A);
    const b = sessions.find(({ externalKey }) => externalKey === B);
    if (!a || !b) throw new Error('Expected two bound conversations');
    const rules = schema.sessionScopeRules;
    const rule = app.db.select().from(rules).where(eq(rules.sessionId, a.id)).get();
    if (!rule) throw new Error('Expected a rule for conversation A');
    const expectCaps = (hasA: boolean) => {
      expect(app.sessionCaps.has(a.id, refA)).toBe(hasA);
      expect(app.sessionCaps.has(b.id, refB)).toBe(true);
    };

    await fetchPage(A, childA);
    await fetchPage(B, childB);
    expectCaps(true);
    const oldCaps = app.sessionCaps.forSession(a.id);
    const path = `/api/sessions/${a.id}`;
    expect((await app.fetch(`${path}/rules/${rule.id}/revoke`, human(admin))).status).toBe(200);
    expectCaps(false);
    await oldCaps.grant(refA);
    expectCaps(false);

    await bind(A, rootA);
    await fetchPage(A, childA);
    expectCaps(true);
    await bind(A, rootA);
    expectCaps(false);

    await fetchPage(A, childA);
    expectCaps(true);
    expect((await app.fetch(`${path}/revoke`, human(admin))).status).toBe(200);
    expectCaps(false);
  } finally {
    app.db.$client.close();
    await mock.close();
  }
});

it('preserves capability grants and clears across SQLite reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scopemcp-caps-'));
  const refA = 'notion-file-block://alpha-restart-canary';
  const refB = 'notion-file-block://beta-restart-canary';
  const workspace = createNotionWorkspace([
    { id: childA, type: 'page', title: 'A', body: refA },
    { id: childB, type: 'page', title: 'B', body: refB },
  ]);
  const mock = await startMockNotionUpstream({ http: false });
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  const open = () =>
    makeApp({ dbPath: join(dir, 'caps.db'), notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
  let app = open();
  const restart = () => {
    app.db.$client.close();
    app = open();
  };

  try {
    const admin = await setupAdmin(app);
    seedNotion(app, mock, Date.now());
    const {
      tokens: { access_token: token },
    } = await obtainTokens(app.fetch, admin);
    for (const [conversation, id] of [
      [A, childA],
      [B, childB],
    ] as const) {
      await bindConversation(app.fetch, token, admin, conversation, scopeRule(id, false).selector);
      const { result } = await conversationCall(app.fetch, token, conversation, 'notion_fetch', {
        id,
      });
      expect(result.isError).toBe(false);
    }
    const rows = app.db.select().from(schema.workSessions).all();
    const a = rows.find(({ externalKey }) => externalKey === A);
    const b = rows.find(({ externalKey }) => externalKey === B);
    if (!a || !b) throw new Error('Expected both conversations');
    const rules = schema.sessionScopeRules;
    const rule = app.db.select().from(rules).where(eq(rules.sessionId, a.id)).get();
    if (!rule) throw new Error('Expected a rule for conversation A');
    const expectCaps = (hasA: boolean) => {
      expect(app.sessionCaps.has(a.id, refA)).toBe(hasA);
      expect(app.sessionCaps.has(b.id, refB)).toBe(true);
    };
    restart();
    expectCaps(true);
    const oldCaps = app.sessionCaps.forSession(a.id);
    const response = await app.fetch(`/api/sessions/${a.id}/rules/${rule.id}/revoke`, human(admin));
    expect(response.status).toBe(200);
    await oldCaps.grant(refA);
    expectCaps(false);
    restart();
    expectCaps(false);
  } finally {
    app.db.$client.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
