import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPAQUE_ERROR_TEXT } from '@scopemcp/core';
import SqliteDatabase from 'better-sqlite3';
import { expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { sha256Hex } from '../../server/src/security.js';
import {
  BASE,
  bindConversation,
  conversationCall,
  form,
  httpFetcher,
  human,
  json,
  mcp,
  obtainTokens,
  signInWithNotion,
  TEST_SETUP_CODE,
  TOOLS_LIST,
  type Tokens,
} from '../../server/test/helpers.js';
import { persistedDoFiles, startWrangler } from './support/wrangler.js';

const vaultKey = Buffer.alloc(32, 7).toString('base64');
const alpha = 'v1.workers-alpha';
const beta = 'v1.workers-beta';
const rootA = fixtureId(1);
const childA = fixtureId(2);
const rootB = fixtureId(3);
const childB = fixtureId(4);
const extra = fixtureId(5);
const refA = 'notion-file-block://workers-alpha-capability';
const query = 'workers-search-canary';
const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };
const docs = [
  { id: rootA, title: 'Root Alpha Canary' },
  {
    id: childA,
    title: 'Child Alpha Canary',
    parent: rootA,
    body: `Private alpha body ${refA}`,
    highlight: `${query} Private alpha snippet`,
  },
  { id: rootB, title: 'Root Beta Canary' },
  {
    id: childB,
    title: 'Child Beta Canary',
    parent: rootB,
    body: 'Private beta body',
    highlight: `${query} Private beta snippet`,
  },
  { id: extra, title: 'Expansion Canary', body: 'Private expansion body' },
];

it('serves Stage 1 over HTTP and preserves policy and signed bindings across a workerd restart', async () => {
  const persistTo = mkdtempSync(join(tmpdir(), 'scopemcp-worker-e2e-'));
  const mock = await startMockNotionUpstream({ http: true });
  const workspace = createNotionWorkspace(docs.map((doc) => ({ ...doc, type: 'page' })));
  mock.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  const start = () =>
    startWrangler({
      persistTo,
      vars: {
        PUBLIC_BASE_URL: BASE,
        NOTION_MCP_URL: mock.mcpUrl,
        VAULT_MASTER_KEY: vaultKey,
        SETUP_CODE: TEST_SETUP_CODE,
      },
    });
  let worker: Awaited<ReturnType<typeof start>> | undefined;
  try {
    worker = await start();
    let fetch = httpFetcher(worker.url);
    const health = await fetch('/healthz');
    expect(health.status, (await health.text()) + worker.output()).toBe(200);
    const admin = await signInWithNotion(fetch, mock, {
      setupCode: TEST_SETUP_CODE,
      mockFetch: globalThis.fetch,
    });
    expect(admin.response.headers.get('Location')).toBe('/ui/');
    expect(mock.counts.codeExchange).toBe(1);
    expect(mock.counts.getSelf).toBe(1);
    expect((await fetch('/api/login', json({}))).status).toBe(404);

    const connect = await fetch('/api/adapters/notion/connect', human(admin));
    expect(connect.status).toBe(200);
    const { authorizationUrl } = (await connect.json()) as { authorizationUrl: string };
    const redirect = await globalThis.fetch(authorizationUrl, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const callback = new URL(redirect.headers.get('Location') ?? '');
    expect(callback.origin).toBe(BASE);
    const finish = await fetch(callback.pathname + callback.search, {
      headers: { Cookie: admin.cookie },
    });
    expect(finish.status).toBe(302);
    expect(finish.headers.get('Location')).toBe('/ui/?connected=notion');
    expect(mock.counts.codeExchange).toBe(2);
    mock.expireAccessTokens();

    const readOnboarding = async () => {
      const response = await fetch('/api/onboarding', human(admin, { method: 'GET' }));
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      return response.json();
    };
    const onboarding = {
      mcpUrl: `${BASE}/mcp`,
      profileUrl: null,
      steps: { signIn: true, connectClient: false, tryIt: false },
    };
    expect(await readOnboarding()).toEqual(onboarding);

    const { client, tokens } = await obtainTokens(fetch, admin);
    const refreshed = await fetch(
      '/token',
      form(
        new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: client.clientId,
          refresh_token: tokens.refresh_token,
        }),
      ),
    );
    expect(refreshed.status).toBe(200);
    const { access_token: token, refresh_token: refreshToken } = (await refreshed.json()) as Tokens;
    expect(token).not.toBe(tokens.access_token);
    expect(refreshToken).not.toBe(tokens.refresh_token);
    const listed = await mcp(fetch, token, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'notion_search' }),
          expect.objectContaining({ name: 'notion_fetch' }),
          expect.objectContaining({ name: 'scope_request_expansion' }),
        ]),
      },
    });

    expect(await readOnboarding()).toEqual({
      ...onboarding,
      steps: { ...onboarding.steps, connectClient: true },
    });
    await bindConversation(fetch, token, admin, alpha, scopeRule(rootA, true).selector);
    await bindConversation(fetch, token, admin, beta, scopeRule(rootB, true).selector);
    const call = (conversation: string, tool: string, args: object) =>
      conversationCall(fetch, token, conversation, tool, args);
    const fetchPage = (conversation: string, id: string) =>
      call(conversation, 'notion_fetch', { id });
    async function expectIsolation() {
      for (const [conversation, allowed, denied, body] of [
        [alpha, childA, childB, 'Private alpha body'],
        [beta, childB, childA, 'Private beta body'],
      ] as const) {
        const own = await fetchPage(conversation, allowed);
        expect(own.result.isError).toBe(false);
        expect(own.text).toContain(body);
        expect((await fetchPage(conversation, denied)).result).toEqual(opaque);
      }
    }
    await expectIsolation();
    expect(mock.counts.refresh).toBe(1);
    workspace.searchLeaks.push(childA, childB);
    const search = await call(alpha, 'notion_search', { query });
    expect(search.result.isError).toBe(false);
    expect(search.text).toContain('Private alpha snippet');
    expect(search.text).not.toContain('Private beta snippet');

    expect((await fetchPage(beta, extra)).result).toEqual(opaque);
    const cardCall = async (name: string, args: object, meta = {}) => {
      const response = await mcp(
        fetch,
        token,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args, _meta: meta },
        },
        { 'MCP-Protocol-Version': '2026-07-28' },
      );
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    const expansion = await cardCall(
      'scope_request_expansion',
      {
        adapterId: 'notion',
        selector: scopeRule(extra, false).selector,
        reason: 'Expansion reason canary',
      },
      {
        'com.anthropic/session': beta,
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
          },
        },
      },
    );
    expect(expansion.structuredContent.status).toBe('PENDING_USER_APPROVAL');
    const { requestId } = expansion.structuredContent;
    const ticket = expansion._meta['scopemcp/approvalCard'].statusTicket;
    expect(ticket).not.toBe(requestId);
    expect((await cardCall('scope_setup_status', { ticket })).structuredContent).toEqual({
      status: 'pending',
    });
    const approvalPath = `/api/approvals/${requestId}`;
    const detail = await fetch(approvalPath, human(admin, { method: 'GET' }));
    expect(detail.status).toBe(200);
    const {
      csrfNonce,
      session: { id: betaId },
    } = (await detail.json()) as {
      csrfNonce: string;
      session: { id: string };
    };
    const body = { csrfNonce };
    expect(
      (await fetch(`${approvalPath}/approve`, human(undefined, { bearer: token, body }))).status,
    ).toBe(403);
    const approved = await fetch(`${approvalPath}/approve`, human(admin, { body }));
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({
      ok: true,
      status: 'APPROVED',
      allowed: expect.any(Object),
    });
    expect((await cardCall('scope_setup_status', { ticket })).structuredContent).toEqual({
      status: 'approved',
      allowed: { count: 1, items: [{ adapterId: 'notion', label: extra }] },
    });
    expect((await fetchPage(beta, extra)).text).toContain('Private expansion body');
    expect((await fetchPage(alpha, extra)).result).toEqual(opaque);

    const createSigned = async (id: string) => {
      const response = await fetch(
        '/api/signed-sessions',
        human(admin, {
          body: { adapterId: 'notion', rules: [{ selector: scopeRule(id, true).selector }] },
        }),
      );
      expect(response.status).toBe(201);
      return response.json() as Promise<{ id: string; sessionToken: string }>;
    };
    const signedA = await createSigned(rootA);
    const signedB = await createSigned(rootB);
    const initialized = await mcp(fetch, token, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialized.headers.get('Mcp-Session-Id');
    if (!transportId) throw new Error('Missing MCP session ID');
    const transportHash = sha256Hex(transportId);
    const signedCall = async (name: string, sessionToken: string, args = {}) => {
      const response = await mcp(
        fetch,
        token,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, arguments: { ...args, session_token: sessionToken } },
        },
        { 'Mcp-Session-Id': transportId },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await signedCall('notion_fetch', signedA.sessionToken, { id: childA })).toMatchObject({
      result: { isError: false },
    });
    // A different code is valid independently but cannot replace this transport's binding.
    expect(
      (
        await conversationCall(fetch, token, undefined, 'scope_status', {
          session_token: signedB.sessionToken,
        })
      ).result.isError,
    ).toBe(false);
    async function expectHoppingDenial() {
      expect(await signedCall('scope_status', signedB.sessionToken)).toMatchObject({
        result: { isError: true, structuredContent: { error: 'SESSION_HOPPING_DETECTED' } },
      });
    }
    await expectHoppingDenial();

    const getSessions = await fetch('/api/sessions', human(admin, { method: 'GET' }));
    expect(getSessions.status).toBe(200);
    const { sessions } = (await getSessions.json()) as {
      sessions: { id: string; rules: { id: string; selector: { resourceId: string } }[] }[];
    };
    const betaRule = sessions
      .find(({ id }) => id === betaId)
      ?.rules.find(({ selector }) => selector.resourceId === extra);
    const signedRule = sessions.find(({ id }) => id === signedA.id)?.rules[0];
    if (!betaRule || !signedRule) throw new Error('Expected saved rules');
    for (const [id, rule] of [
      [betaId, betaRule],
      [signedA.id, signedRule],
    ] as const) {
      expect(
        (await fetch(`/api/sessions/${id}/rules/${rule.id}/revoke`, human(admin))).status,
      ).toBe(200);
    }
    expect((await fetchPage(beta, extra)).result).toEqual(opaque);
    const auditPath = '/api/audit';
    const readAudit = async () => {
      const response = await fetch(auditPath, human(admin, { method: 'GET' }));
      expect(response.status).toBe(200);
      const text = await response.text();
      for (const doc of docs) {
        for (const canary of [doc.title, doc.body, doc.highlight]) {
          if (canary) expect(text).not.toContain(canary);
        }
      }
      for (const canary of [
        query,
        refA,
        csrfNonce,
        token,
        refreshToken,
        transportId,
        'Expansion reason canary',
      ]) {
        expect(text).not.toContain(canary);
      }
      return (JSON.parse(text) as { entries: { reasonCode: string }[] }).entries;
    };
    const before = await readAudit();
    expect(before).toEqual(
      expect.arrayContaining(
        ['HUMAN_APPROVED', 'RULE_REVOKED', 'SESSION_HOPPING_DETECTED'].map((reasonCode) =>
          expect.objectContaining({ reasonCode }),
        ),
      ),
    );

    const ui = await fetch('/ui/');
    expect(ui.status).toBe(200);
    const index = await ui.text();
    expect(index).toContain('<title>ScopeMCP</title>');
    const asset = index.match(/src="(\/ui\/assets\/[^"]+)"/)?.[1];
    if (!asset) throw new Error('Missing built web JavaScript asset');
    expect((await fetch(asset)).status).toBe(200);
    expect(await (await fetch('/ui/sessions')).text()).toBe(index);
    expect((await fetch('/ui/assets/missing.js')).status).toBe(404);
    const missing = await fetch('/api/nope');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });

    function expectStoredState() {
      const files = persistedDoFiles(persistTo);
      expect(files).toHaveLength(1);
      const [file] = files;
      if (!file) throw new Error('Missing Durable Object SQLite file');
      const db = new SqliteDatabase(file, { readonly: true });
      try {
        const a = db.prepare('SELECT id FROM work_sessions WHERE external_key = ?').get(alpha) as {
          id: string;
        };
        expect(
          db.prepare('SELECT ref_hash FROM session_capabilities WHERE session_id = ?').all(a.id),
        ).toEqual([{ ref_hash: sha256Hex(refA) }]);
        expect(
          db
            .prepare('SELECT ref_hash FROM session_capabilities WHERE session_id = ?')
            .all(signedA.id),
        ).toEqual([]);
        expect(
          db
            .prepare(
              'SELECT session_id, client_id FROM transport_sessions WHERE transport_hash = ?',
            )
            .get(transportHash),
        ).toEqual({ session_id: signedA.id, client_id: client.clientId });
      } finally {
        db.close();
      }
    }

    await worker.stop();
    expectStoredState();
    worker = await start();
    fetch = httpFetcher(worker.url);
    expect(await readAudit()).toEqual(before);
    expect(await readOnboarding()).toEqual({
      ...onboarding,
      steps: { signIn: true, connectClient: true, tryIt: true },
    });
    await expectIsolation();
    expect((await fetchPage(beta, extra)).result).toEqual(opaque);
    await expectHoppingDenial();
    await worker.stop();
    expectStoredState();
  } finally {
    await worker?.stop();
    await mock.close();
    rmSync(persistTo, { recursive: true, force: true });
  }
});

it('fails closed when the vault Worker secret is missing', async () => {
  const persistTo = mkdtempSync(join(tmpdir(), 'scopemcp-worker-config-'));
  let worker: Awaited<ReturnType<typeof startWrangler>> | undefined;
  try {
    worker = await startWrangler({ persistTo, vars: { PUBLIC_BASE_URL: BASE } });
    const response = await fetch(`${worker.url}/healthz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'server_misconfigured' });
  } finally {
    await worker?.stop();
    rmSync(persistTo, { recursive: true, force: true });
  }
});

it('serves health but refuses owner setup without SETUP_CODE', async () => {
  const persistTo = mkdtempSync(join(tmpdir(), 'scopemcp-worker-setup-'));
  let worker: Awaited<ReturnType<typeof startWrangler>> | undefined;
  try {
    worker = await startWrangler({
      persistTo,
      vars: { PUBLIC_BASE_URL: BASE, VAULT_MASTER_KEY: vaultKey },
    });
    const fetch = httpFetcher(worker.url);
    expect((await fetch('/healthz')).status).toBe(200);
    expect(await (await fetch('/api/setup')).json()).toEqual({ required: true, link: false });
    const setup = await fetch('/api/setup', json({ setupCode: TEST_SETUP_CODE }));
    expect(setup.status).toBe(503);
    expect(await setup.json()).toEqual({ error: 'setup_code_not_configured' });
  } finally {
    await worker?.stop();
    rmSync(persistTo, { recursive: true, force: true });
  }
});
