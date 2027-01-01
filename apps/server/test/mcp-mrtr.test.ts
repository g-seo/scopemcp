import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  argumentsDigest,
  loadVaultKeyring,
  REQUEST_STATE_TTL_MS,
  type RequestStateBinding,
  RequestStateSealer,
  schema,
} from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fixtureId,
  scopeRule,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  CLIENT_CAPABILITIES_META_KEY,
  type InputAttempt,
  type InputRequest,
  type McpToolContext,
  type McpToolHandler,
} from '../src/mcp-extensions.js';
import {
  BASE,
  bindConversation,
  human,
  loginOtherHuman,
  makeApp,
  mcp,
  seedNotion,
  setupAdmin,
  tokensFor,
} from './helpers.js';
import { expectMcpSchema } from './support/mcp-schema.js';

const MCP_2026 = '2026-07-28';
const SERVER_META = {
  'io.modelcontextprotocol/serverInfo': { name: 'scopemcp', version: '0.0.0' },
};
const ROOT = fixtureId(1);
const ARGS = { a: 1, b: { c: 2 } };
const URL_CAPS = { elicitation: { url: {} } };
const URL_REQUEST: InputRequest = {
  method: 'elicitation/create',
  params: { mode: 'url', message: 'Approve', url: `${BASE}/ui/approvals/x` },
};
const FORM_REQUEST: InputRequest = {
  method: 'elicitation/create',
  params: {
    message: 'Approve',
    requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
  },
};
const ACCEPT = { confirm: { action: 'accept' } };
const STATE = { step: 1, marker: 'private-handler-state' };
const FIRST_KEY = Buffer.alloc(32, 1).toString('base64');
const SECOND_KEY = Buffer.alloc(32, 2).toString('base64');

function keyring(id = 'old', key = FIRST_KEY, previous?: string) {
  return loadVaultKeyring({
    databasePath: ':memory:',
    env: { VAULT_KEY_ID: id, VAULT_MASTER_KEY: key, VAULT_PREVIOUS_KEYS: previous },
  });
}

describe('MRTR gateway', () => {
  let app: ReturnType<typeof makeApp>;
  let mock: Awaited<ReturnType<typeof startMockNotionUpstream>>;
  let admin: Awaited<ReturnType<typeof setupAdmin>>;
  let dir: string;
  let token: string;
  let now: number;
  let id: number;
  const calls: { ctx: McpToolContext; attempt?: InputAttempt }[] = [];

  function handler(name: string, request: InputRequest): McpToolHandler {
    return {
      tool: { name, description: 'Request approval', inputSchema: { type: 'object' } },
      call(ctx) {
        if (ctx.resumed) {
          calls.push({ ctx });
          return { content: [], structuredContent: ctx.resumed, isError: false };
        }
        const attempt = ctx.requestInput({ confirm: request }, STATE);
        calls.push({ ctx, attempt });
        return attempt.supported
          ? attempt.result
          : { content: [], structuredContent: { unsupported: attempt.reason }, isError: false };
      },
    };
  }

  function open(vaultKeyring = keyring()) {
    return makeApp({
      dbPath: join(dir, 'scopes.db'),
      clock: () => now,
      notionMcpUrl: mock.mcpUrl,
      fetch: mock.fetch,
      vaultKeyring,
      mcpTools: [
        handler('mrtr_confirm', URL_REQUEST),
        handler('mrtr_other', URL_REQUEST),
        handler('mrtr_form', FORM_REQUEST),
      ],
    });
  }

  function restart(vaultKeyring: ReturnType<typeof keyring>) {
    app.db.$client.close();
    app = open(vaultKeyring);
  }

  async function access(humanSession = admin) {
    return (await tokensFor(app.fetch, humanSession, `${BASE}/mcp`)).tokens.access_token;
  }

  const bind = (conversation: string, bearer = token, humanSession = admin) =>
    bindConversation(app.fetch, bearer, humanSession, conversation, scopeRule(ROOT).selector);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'scopemcp-mrtr-'));
    now = Date.now();
    calls.length = 0;
    id = 0;
    mock = await startMockNotionUpstream({ http: false });
    app = open();
    admin = await setupAdmin(app.fetch);
    seedNotion(app, mock, now);
    token = await access();
    await bind('A');
  });

  afterEach(async () => {
    app.db.$client.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  type Options = {
    bearer?: string;
    tool?: string;
    args?: Record<string, unknown>;
    conversation?: string | null;
    caps?: unknown;
    version?: string | null;
    transport?: string;
  };

  async function call(
    fields: Record<string, unknown> = {},
    {
      bearer = token,
      tool = 'mrtr_confirm',
      args = ARGS,
      conversation = 'A',
      caps = URL_CAPS,
      version = MCP_2026,
      transport,
    }: Options = {},
  ) {
    const response = await mcp(
      app.fetch,
      bearer,
      {
        jsonrpc: '2.0',
        id: ++id,
        method: 'tools/call',
        params: {
          name: tool,
          arguments: args,
          _meta: {
            ...(conversation !== null && { 'com.anthropic/session': conversation }),
            ...(caps !== null && { [CLIENT_CAPABILITIES_META_KEY]: caps }),
          },
          ...fields,
        },
      },
      {
        ...(version !== null && { 'MCP-Protocol-Version': version }),
        ...(transport && { 'Mcp-Session-Id': transport }),
      },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }

  async function issue(options?: Options) {
    const { result } = await call({}, options);
    expect(result?.resultType).toBe('input_required');
    const state = result?.requestState;
    if (typeof state !== 'string') throw new Error('Missing request state');
    return state;
  }

  function snapshot() {
    const {
      workSessions,
      transportSessions,
      bindTickets,
      approvalRequests,
      auditLogs,
      sessionCapabilities,
    } = schema;
    return {
      sessions: app.db.select().from(workSessions).all(),
      transport: app.db.select().from(transportSessions).all(),
      tickets: app.db.$count(bindTickets),
      approvals: app.db.select().from(approvalRequests).all(),
      audit: app.db.select().from(auditLogs).all(),
      caps: app.db.select().from(sessionCapabilities).all(),
      upstream: { ...mock.counts },
      handlerCalls: calls.length,
    };
  }

  async function reject(fields: Record<string, unknown>, options?: Options) {
    const before = snapshot();
    expect(await call(fields, options)).toStrictEqual({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Invalid request state' },
    });
    expect(snapshot()).toStrictEqual(before);
  }

  it('AC-1 issues URL input only to a capable 2026 client and validates the result', async () => {
    const { result } = await call();
    expect(result).toStrictEqual({
      resultType: 'input_required',
      inputRequests: { confirm: URL_REQUEST },
      requestState: expect.any(String),
      _meta: SERVER_META,
    });
    expectMcpSchema('InputRequiredResult', result);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ctx.resumed).toBeNull();

    for (const caps of [
      null,
      {},
      { elicitation: { form: {} } },
      { elicitation: {} },
      { elicitation: { url: true } },
    ]) {
      const { result: fallback } = await call({}, { caps });
      expect(fallback).toStrictEqual({
        content: [],
        structuredContent: { unsupported: 'client_capability' },
        isError: false,
        resultType: 'complete',
        _meta: SERVER_META,
      });
      expectMcpSchema('CallToolResult', fallback);
    }
    const form = await call({}, { tool: 'mrtr_form', caps: { elicitation: {} } });
    expect(form.result?.inputRequests).toEqual({ confirm: FORM_REQUEST });
    expectMcpSchema('InputRequiredResult', form.result);

    for (const version of ['2025-06-18', null]) {
      const legacy = await call({}, { version });
      expect(legacy.result).toStrictEqual({
        content: [],
        structuredContent: { unsupported: 'protocol_version' },
        isError: false,
      });
    }
  });

  it('AC-2 rejects malformed, expired and differently bound retries before any effects', async () => {
    const otherClient = await access();
    const other = await loginOtherHuman(app);
    const otherToken = await access(other);
    await bind('B');

    // Give the other user a real active binding for the same conversation name.
    const firstUser = app.db
      .select()
      .from(schema.workSessions)
      .all()
      .find((session) => session.externalKey === 'A');
    if (!firstUser) throw new Error('Missing conversation A');
    app.db
      .insert(schema.workSessions)
      .values({ ...firstUser, id: fixtureId(99), userId: other.id })
      .run();

    const issued = now;
    const requestState = await issue();
    const valid = { requestState, inputResponses: ACCEPT };
    const flipped =
      requestState.slice(0, 10) + (requestState[10] === 'A' ? 'B' : 'A') + requestState.slice(11);
    for (const bad of [
      flipped,
      requestState.slice(0, -8),
      `${requestState}aaaa`,
      `${requestState}=`,
      requestState.replace(/^v1/, 'v2'),
      5,
      '',
      'x'.repeat(9000),
    ]) {
      await reject({ ...valid, requestState: bad });
    }
    await reject({ inputResponses: ACCEPT });
    await reject({ ...valid, inputResponses: [] });
    await reject({ ...valid, inputResponses: { confirm: 'accept' } });
    for (const binding of [
      { bearer: otherToken },
      { bearer: otherClient },
      { tool: 'mrtr_other' },
      { args: { a: 2, b: { c: 2 } } },
      { args: { ...ARGS, d: 1 } },
      { conversation: 'B' },
      { conversation: 'unbound' },
      { conversation: null },
    ]) {
      await reject(valid, binding);
    }
    now = issued + REQUEST_STATE_TTL_MS;
    await reject(valid);
    now = issued + REQUEST_STATE_TTL_MS - 1;
    const responses = { ...ACCEPT, unsolicited: { action: 'accept' } };
    const { result } = await call(
      { requestState, inputResponses: responses },
      { args: { b: { c: 2 }, a: 1 } },
    );
    expect(result).toStrictEqual({
      content: [],
      structuredContent: { responses: ACCEPT, state: STATE },
      isError: false,
      resultType: 'complete',
      _meta: SERVER_META,
    });
    expect(calls.at(-1)?.ctx.resumed).toStrictEqual({ responses: ACCEPT, state: STATE });
    expectMcpSchema('CallToolResult', result);
  });

  it('AC-2 verifies a signed-session retry before claiming or recording its transport', async () => {
    const signed = async () => {
      const response = await app.fetch(
        '/api/signed-sessions',
        human(admin, {
          body: { adapterId: 'notion', rules: [scopeRule(ROOT)] },
        }),
      );
      expect(response.status).toBe(201);
      return (await response.json()) as { id: string; sessionToken: string };
    };
    const first = await signed();
    const second = await signed();
    const options = (sessionToken: string, transport: string): Options => ({
      conversation: null,
      args: { ...ARGS, session_token: sessionToken },
      transport,
    });
    const requestState = await issue(options(first.sessionToken, 'first-transport'));
    const retry = { requestState, inputResponses: ACCEPT };
    await reject(retry, options(second.sessionToken, 'second-transport'));
    await reject(retry, options(second.sessionToken, 'first-transport'));
    expect(
      (await call(retry, options(first.sessionToken, 'first-transport'))).result,
    ).toMatchObject({
      structuredContent: { responses: ACCEPT, state: STATE },
    });
  });

  it('AC-2 resumes across rotation with the previous key and keeps legacy retries fresh', async () => {
    const requestState = await issue();
    const retry = { requestState, inputResponses: ACCEPT };
    restart(keyring('new', SECOND_KEY, `old:${FIRST_KEY}`));
    const resumed = await call(retry);
    expect(resumed.result?.structuredContent).toStrictEqual({ responses: ACCEPT, state: STATE });
    expectMcpSchema('CallToolResult', resumed.result);
    restart(keyring('new', SECOND_KEY));
    await reject(retry);
    const legacy = await call(retry, { version: '2025-06-18' });
    expect(legacy.result?.structuredContent).toStrictEqual({ unsupported: 'protocol_version' });
    expect(calls.at(-1)?.ctx.resumed).toBeNull();
  });
});

describe('RequestStateSealer', () => {
  it('authenticates each binding component and encrypts handler state with a fresh IV', () => {
    const binding: RequestStateBinding = {
      userId: 'user',
      clientId: 'client',
      toolName: 'tool',
      argsDigest: argumentsDigest(ARGS),
      sessionId: 'session',
    };
    const sealer = new RequestStateSealer(keyring());
    const payload = { keys: ['confirm'], state: STATE };
    const token = sealer.seal(binding, payload, 1000);
    expect(sealer.seal(binding, payload, 1000)).not.toBe(token);
    expect(Buffer.from(token.slice(3), 'base64url').includes(STATE.marker)).toBe(false);
    for (const key of Object.keys(binding) as (keyof RequestStateBinding)[]) {
      expect(sealer.open({ ...binding, [key]: 'different' }, token, 1000), key).toBeNull();
    }
    expect(sealer.open(binding, token, 999)).toBeNull();
    expect(sealer.open(binding, token, 1000)).toStrictEqual(payload);
    expect(() => sealer.seal(binding, { keys: [], state: 'x'.repeat(4096) }, 1000)).toThrow();
    expect(argumentsDigest({ a: [1, 2] })).not.toBe(argumentsDigest({ a: [2, 1] }));
  });
});
