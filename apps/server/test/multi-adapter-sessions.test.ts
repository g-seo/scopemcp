import { randomBytes } from 'node:crypto';
import { OPAQUE_ERROR_TEXT, schema } from '@scopemcp/core';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  fixtureId,
} from '../../../packages/adapter-notion/test/support/notion-workspace.js';
import {
  type MockGoogleUpstream,
  startMockGoogleUpstream,
} from '../../../packages/core/test/support/mock-google-upstream.js';
import {
  type MockNotionUpstream,
  startMockNotionUpstream,
} from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  BASE,
  barrier,
  bindTicket,
  connectDrive,
  conversationCall,
  type DriveCall,
  type Fetcher,
  googleConfig,
  human,
  loginOtherHuman,
  makeApp,
  mcpAt,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  tokensFor,
  upstreamDispatcher,
} from './helpers.js';

const { approvalRequests, auditLogs, bindTickets, sessionScopeRules, workSessions } = schema;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const DOC_MIME = 'application/vnd.google-apps.document';
const NOTION_A = fixtureId(1);
const NOTION_B = fixtureId(2);
const NOTION_HIDDEN = fixtureId(3);
// Drive IDs: realistic mixed case, case-distinct pairs, an uppercase UUID-shaped ID, an ID
// identical to a Notion UUID, and a short ID.
const FOLDER = '1FoLdErAbCdEfGhIjKlMnOpQrStUvWx';
const DOC = '1DoCuMeNtAbCdEfGhIjKlMnOpQ_x-9Z';
const LOOSE = '1LoOsEfIlEaBcDeFgHiJkLmNoPqRsT';
const CASE_A = '1CaSeSeNsItIvEaBcDeFgH';
const CASE_B = '1cAsEsEnSiTiVeAbCdEfGh';
const UPPER_UUID = 'ABCDEF01-2345-4789-ABCD-EF0123456789';
const SHARED_ID = NOTION_A;
const SHORT = 'Ab3xY';
const TITLE = 'PrivatePayrollTitle';
const PADDED_JSON = Buffer.from('{ "sub": "test-user" }').toString('base64url');
const NEWLINE_JSON = Buffer.from('{\n"sub":"x"\n}').toString('base64url');
const EY_ID = 'eyNoRmAlDrIvEiDaBcDeFg';
const EW_ID = 'ewNoRmAlDrIvEiDaBcDeFg';
const BEARER = randomBytes(30).toString('base64url');
const TRASHED = '1TrAsHeDfIlEaBcDeFgHiJkLmNo';
const SHORTCUT = '1ShOrTcUtFiLeAbCdEfGhIjKlMn';
const MISMATCH = '1MiSmAtChFiLeAbCdEfGhIjKlMn';
const MALFORMED = '1MaLfOrMeDfIlEaBcDeFgHiJkLm';
const ERRORED = '1ErRoReDfIlEaBcDeFgHiJkLmNo';
const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };
const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const drive = (resourceId: string, resourceType = 'file', displayLabel?: string) => ({
  adapterId: 'gdrive',
  selector: { resourceId, resourceType, includeDescendants: resourceType === 'folder' },
  ...(displayLabel === undefined ? {} : { displayLabel }),
});
const notionRule = (resourceId: string) => ({
  adapterId: 'notion',
  selector: { resourceId, resourceType: 'page', includeDescendants: true },
});

let google: MockGoogleUpstream;
let notion: MockNotionUpstream;
let dispatcher: ReturnType<typeof upstreamDispatcher>;
let app: ReturnType<typeof makeApp>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let token: string;
let userId: string;
let now: number;

function synthesize({ name, args }: DriveCall): unknown {
  if (name !== 'get_file_metadata') return undefined;
  const structured = (value: Record<string, unknown>) => ({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  });
  switch (args.fileId) {
    case TRASHED:
      return structured({ id: TRASHED, title: 'Trashed', mimeType: DOC_MIME, trashed: true });
    case SHORTCUT:
      return structured({
        id: SHORTCUT,
        title: 'Shortcut',
        mimeType: SHORTCUT_MIME,
        shortcutDetails: { targetId: DOC },
      });
    case MISMATCH:
      return structured({ id: DOC, title: 'Other', mimeType: DOC_MIME });
    case MALFORMED:
      return structured({ id: MALFORMED, fileId: DOC, mimeType: DOC_MIME, trashed: 'no' });
    case ERRORED:
      return { content: [{ type: 'text', text: 'Permission denied' }], isError: true };
    default:
      return undefined;
  }
}

beforeEach(async () => {
  now = Date.now();
  google = await startMockGoogleUpstream({ http: false });
  google.now = () => now;
  google.addFiles(
    { id: FOLDER, title: 'Drive Folder', mimeType: FOLDER_MIME, parentId: null },
    {
      id: DOC,
      title: 'Drive Doc',
      mimeType: DOC_MIME,
      parentId: FOLDER,
      fileContent: `Drive text https://www.notion.so/${NOTION_A.replaceAll('-', '')} and https://www.notion.so/${NOTION_HIDDEN.replaceAll('-', '')}`,
    },
    { id: LOOSE, title: 'Loose', mimeType: DOC_MIME, parentId: null },
    { id: CASE_A, title: 'Case A', mimeType: DOC_MIME, parentId: null, fileContent: 'case a' },
    { id: CASE_B, title: 'Case B', mimeType: DOC_MIME, parentId: null, fileContent: 'case b' },
    { id: UPPER_UUID, title: 'Upper', mimeType: DOC_MIME, parentId: null },
    { id: SHARED_ID, title: 'Shared ID', mimeType: DOC_MIME, parentId: null },
    { id: SHORT, title: 'Short', mimeType: DOC_MIME, parentId: null, fileContent: 'short body' },
  );
  notion = await startMockNotionUpstream({ http: false });
  const ws = createNotionWorkspace([
    {
      id: NOTION_A,
      type: 'page',
      title: 'Notion A',
      body: `Links https://drive.google.com/file/d/${DOC}/view https://drive.google.com/file/d/${LOOSE}/view https://drive.google.com/file/d/${SHORT}/view https://docs.google.com/document/d/${UPPER_UUID}/edit`,
    },
    { id: NOTION_B, type: 'page', title: 'Notion B' },
    { id: NOTION_HIDDEN, type: 'page', title: 'Hidden' },
  ]);
  notion.toolResult = (name, args) => ws.toolResult(name, (args ?? {}) as Record<string, unknown>);
  dispatcher = upstreamDispatcher({ notion, google });
  dispatcher.driveResult = synthesize;
  app = makeApp({
    clock: () => now,
    notionMcpUrl: notion.mcpUrl,
    fetch: dispatcher.fetch,
    google: googleConfig(google),
  });
  admin = await setupAdmin(app);
  ({ userId } = seedNotion(app, notion, now));
  expect(await connectDrive(app.fetch, admin, google, 'subject-admin')).toBe(
    '/ui/?connected=gdrive',
  );
  token = (await tokensFor(app.fetch, admin, `${BASE}/mcp`)).tokens.access_token;
});

afterEach(async () => {
  app.db.$client.close();
  await google.close();
  await notion.close();
});

type ToolResult = {
  isError: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function rpc(fetch: Fetcher, path: string, bearer: string, body: unknown) {
  const response = await mcpAt(fetch, path, bearer, body);
  expect(response.status).toBe(200);
  const text = await response.text();
  return { json: JSON.parse(text) as { result: Record<string, unknown> }, text };
}

async function toolCall(path: string, bearer: string, name: string, args: object, meta?: object) {
  const { json, text } = await rpc(app.fetch, path, bearer, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta && { _meta: meta }) },
  });
  return { result: json.result as unknown as ToolResult, text };
}

const tableSnapshot = () => ({
  rules: app.db.select().from(sessionScopeRules).all(),
  sessions: app.db.select().from(workSessions).all(),
  tickets: app.db.select().from(bindTickets).all(),
  approvals: app.db.select().from(approvalRequests).all(),
});

/** A save route under test. `save` sends a rule payload; `rules` reads the session's rules. */
interface Route {
  name: string;
  /** Creates (or prepares) the session and returns a function that saves rule payloads. */
  setup(): Promise<{
    save(body: Record<string, unknown>): Promise<Response>;
    sessionId(): string | undefined;
    /** Calls a tool in this session. */
    call(name: string, args: object): Promise<{ result: ToolResult; text: string }>;
  }>;
  edits: boolean;
}

function sessionIdOf(bindingKind: string, externalKey: string) {
  return app.db
    .select()
    .from(workSessions)
    .where(
      and(
        eq(workSessions.userId, userId),
        eq(workSessions.bindingKind, bindingKind as 'anthropic_session'),
        eq(workSessions.externalKey, externalKey),
      ),
    )
    .get()?.id;
}

const hostRoute = (name: string, metaKey: string, bindingKind: string): Route => ({
  name,
  edits: true,
  async setup() {
    const conversation = `v1.${name}-${randomBytes(4).toString('hex')}`;
    // One ticket is reused until a save consumes it, proving failed saves leave it unused.
    let ticket: string | undefined;
    return {
      async save(body) {
        ticket ??= await bindTicket(app.fetch, token, conversation, metaKey);
        const response = await app.fetch('/api/bind', human(admin, { body: { ticket, ...body } }));
        if (response.ok) ticket = undefined;
        return response;
      },
      sessionId: () => sessionIdOf(bindingKind, conversation),
      call: (tool, args) => toolCall('/mcp', token, tool, args, { [metaKey]: conversation }),
    };
  },
});

let slugCounter = 0;
const createRoute = (name: 'profile' | 'signed', edits: boolean): Route => ({
  name: `${name}${edits ? ' edit' : ' create'}`,
  edits,
  async setup() {
    slugCounter += 1;
    const slug = `mixed-${slugCounter}-${randomBytes(3).toString('hex')}`;
    let id: string | undefined;
    let sessionToken: string | undefined;
    let profileToken: string | undefined;
    const path = name === 'profile' ? '/api/profiles' : '/api/signed-sessions';
    const created = async (body: Record<string, unknown>) => {
      const response = await app.fetch(path, human(admin, { body: { slug, ...body } }));
      if (response.status === 201) {
        const session = (await response.clone().json()) as { id: string; sessionToken?: string };
        id = session.id;
        sessionToken = session.sessionToken;
      }
      return response;
    };
    if (edits) {
      expect((await created({ rules: [notionRule(NOTION_B)] })).status).toBe(201);
    }
    return {
      save: (body) =>
        edits ? app.fetch(`/api/sessions/${id}/rules`, human(admin, { body })) : created(body),
      sessionId: () => id,
      async call(tool, args) {
        if (name === 'signed') {
          return toolCall('/mcp', token, tool, { ...args, session_token: sessionToken });
        }
        profileToken ??= (await tokensFor(app.fetch, admin, `${BASE}/mcp/p/${slug}`)).tokens
          .access_token;
        return toolCall(`/mcp/p/${slug}`, profileToken, tool, args);
      },
    };
  },
});

const ROUTES: Route[] = [
  hostRoute('claude', 'com.anthropic/session', 'anthropic_session'),
  hostRoute('chatgpt', 'openai/session', 'openai_session'),
  createRoute('profile', false),
  createRoute('signed', false),
  createRoute('profile', true),
  createRoute('signed', true),
];

function sessionRules(sessionId: string | undefined) {
  return app.db
    .select()
    .from(sessionScopeRules)
    .where(eq(sessionScopeRules.sessionId, sessionId ?? ''))
    .all();
}

describe('tools/list and scope_request_expansion schemas', () => {
  type Tool = { name: string; inputSchema: Record<string, unknown>; annotations: unknown };
  async function tools(path: string, bearer: string) {
    const { json } = await rpc(app.fetch, path, bearer, TOOLS_LIST);
    return (json.result as { tools: Tool[] }).tools;
  }

  it('advertises tools and a flat expansion schema for the active configured adapters only', async () => {
    const created = await app.fetch(
      '/api/profiles',
      human(admin, { body: { slug: 'schema-profile', rules: [notionRule(NOTION_A)] } }),
    );
    expect(created.status).toBe(201);
    const profileToken = (await tokensFor(app.fetch, admin, `${BASE}/mcp/p/schema-profile`)).tokens
      .access_token;
    const endpoints = [
      ['/mcp', token],
      ['/mcp/p/schema-profile', profileToken],
    ] as const;
    const expansion = (list: Tool[]) =>
      list.find(({ name }) => name === 'scope_request_expansion')?.inputSchema as {
        properties: Record<string, Record<string, unknown>>;
      };

    // Mixed: both adapters active.
    for (const [path, bearer] of endpoints) {
      const list = await tools(path, bearer);
      expect(list.map(({ name }) => name)).toEqual([
        'scope_status',
        'scope_setup',
        'scope_request_expansion',
        'notion_search',
        'notion_fetch',
        'notion_query_database',
        'gdrive_search',
        'gdrive_read',
      ]);
      for (const name of ['gdrive_search', 'gdrive_read']) {
        expect(list.find((tool) => tool.name === name)?.annotations).toEqual(read);
      }
      for (const tool of list) {
        expect(Object.hasOwn(tool.inputSchema.properties as object, 'session_token')).toBe(
          path === '/mcp',
        );
      }
      const schemaJson = JSON.stringify(expansion(list));
      for (const combinator of ['anyOf', 'oneOf', 'allOf', '"not"', '"if"']) {
        expect(schemaJson).not.toContain(combinator);
      }
      const { properties } = expansion(list);
      expect(properties.adapterId).toEqual({ type: 'string', enum: ['notion', 'gdrive'] });
      const selector = properties.selector as {
        properties: { resourceId: { pattern: string; format?: string }; resourceType: unknown };
        required: string[];
        additionalProperties: boolean;
      };
      expect(selector.properties.resourceType).toEqual({
        enum: ['page', 'database', 'folder', 'file'],
      });
      expect(selector.properties.resourceId.format).toBeUndefined();
      const pattern = new RegExp(selector.properties.resourceId.pattern);
      for (const id of [DOC, CASE_A, UPPER_UUID, NOTION_A, SHORT])
        expect(pattern.test(id)).toBe(true);
      expect(pattern.test('https://drive.google.com/x')).toBe(false);
      expect(selector).toMatchObject({
        required: ['resourceId', 'resourceType', 'includeDescendants'],
        additionalProperties: false,
      });
      expect(properties.reason).toEqual({ type: 'string', minLength: 1, maxLength: 500 });
    }

    // Drive only.
    app.upstream.vault.deleteCredentials(userId, 'notion');
    for (const [path, bearer] of endpoints) {
      const list = await tools(path, bearer);
      expect(list.map(({ name }) => name)).toEqual([
        'scope_status',
        'scope_setup',
        'scope_request_expansion',
        'gdrive_search',
        'gdrive_read',
      ]);
      const { properties } = expansion(list);
      expect(properties.adapterId).toEqual({ type: 'string', enum: ['gdrive'] });
      expect(properties.selector).toMatchObject({
        properties: {
          resourceId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
          resourceType: { enum: ['file', 'folder'] },
        },
      });
    }

    // Notion only.
    seedNotion(app, notion, now);
    app.upstream.vault.markReauthRequired(userId, 'gdrive', now);
    for (const [path, bearer] of endpoints) {
      const list = await tools(path, bearer);
      expect(list.map(({ name }) => name)).not.toContain('gdrive_read');
      const { properties } = expansion(list);
      expect(properties.adapterId).toEqual({ type: 'string', enum: ['notion'] });
      expect(properties.selector).toMatchObject({
        properties: { resourceId: { type: 'string', format: 'uuid' } },
      });
    }

    // No active adapter.
    app.upstream.vault.deleteCredentials(userId, 'notion');
    for (const [path, bearer] of endpoints) {
      expect((await tools(path, bearer)).map(({ name }) => name)).toEqual(['scope_status']);
    }
  });
});

describe.each(ROUTES)('rule saves through $name', (route) => {
  it('saves unified mixed rules with exact case, cross-adapter identical IDs and live verification', async () => {
    const session = await route.setup();
    const before = google.toolCalls.length;
    const response = await session.save({
      rules: [
        notionRule(NOTION_A),
        drive(SHARED_ID),
        drive(CASE_A, 'file', 'Case A'),
        drive(CASE_B),
        drive(UPPER_UUID),
        drive(FOLDER, 'folder'),
      ],
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    const stored = sessionRules(session.sessionId());
    expect(
      stored.map(({ adapterId, selector }) => [adapterId, selector.resourceId]).sort(),
    ).toEqual(
      [
        ['gdrive', CASE_A],
        ['gdrive', CASE_B],
        ['gdrive', FOLDER],
        ['gdrive', SHARED_ID],
        ['gdrive', UPPER_UUID],
        ['notion', NOTION_A],
      ].sort(),
    );
    const verified = google.toolCalls
      .slice(before)
      .filter(({ name }) => name === 'get_file_metadata')
      .map(({ args }) => args.fileId);
    expect(verified.sort()).toEqual([CASE_A, CASE_B, FOLDER, SHARED_ID, UPPER_UUID].sort());

    const caseA = await session.call('gdrive_read', { id: CASE_A });
    expect(caseA.result.isError).toBe(false);
    expect(caseA.text).toContain('case a');
    const lower = await session.call('gdrive_read', { id: CASE_A.toLowerCase() });
    expect(lower.result).toEqual(opaque);
  });

  it('rejects invalid payloads atomically without consuming tickets or contacting Drive needlessly', async () => {
    const session = await route.setup();
    const cases: [object, number, string][] = [
      [{ rules: [notionRule(NOTION_A), drive(DOC), drive(DOC)] }, 400, 'invalid_selector'],
      [{ rules: [drive(LOOSE), drive(LOOSE, 'file', 'again')] }, 400, 'invalid_selector'],
      [
        { rules: [notionRule(NOTION_A), notionRule(NOTION_A.toUpperCase())] },
        400,
        'invalid_selector',
      ],
      [{ rules: [notionRule(NOTION_A), drive('root', 'folder')] }, 400, 'invalid_selector'],
      [{ rules: [drive('ya29.a0AfH6SMBx')] }, 400, 'invalid_selector'],
      [{ rules: [drive('ya29a0AfH6SMBxLongToken')] }, 400, 'invalid_selector'],
      [{ rules: [drive('scp_session_token_value')] }, 400, 'invalid_selector'],
      [{ rules: [drive('a'.repeat(129))] }, 400, 'invalid_selector'],
      [{ rules: [drive(PADDED_JSON)] }, 400, 'invalid_selector'],
      [{ rules: [drive(NEWLINE_JSON)] }, 400, 'invalid_selector'],
      [{ rules: [{ selector: drive(DOC).selector }] }, 400, 'invalid_request'],
      [{ rules: [{ ...drive(DOC), adapterId: 'dropbox' }] }, 400, 'invalid_request'],
      [{ adapterId: 'notion', rules: [drive(DOC)] }, 400, 'invalid_request'],
      [
        { rules: [{ adapterId: 'notion', selector: drive(DOC).selector }] },
        400,
        'invalid_selector',
      ],
      [
        { rules: [{ adapterId: 'gdrive', selector: notionRule(NOTION_A).selector }] },
        400,
        'invalid_selector',
      ],
    ];
    for (const [title, id] of [
      ['title', TITLE],
      ['bearer', BEARER],
      ['short missing', 'zZ9'],
      ['missing', '1MiSsInGfIlEaBcDeFgHiJkLmNo'],
      ['trashed', TRASHED],
      ['shortcut', SHORTCUT],
      ['mismatched', MISMATCH],
      ['malformed', MALFORMED],
      ['error', ERRORED],
    ] as const) {
      cases.push([
        { rules: [notionRule(NOTION_A), drive(id, 'file', title)] },
        400,
        'resource_unverified',
      ]);
    }
    // Type mismatches in both directions.
    cases.push([
      { rules: [notionRule(NOTION_A), drive(FOLDER, 'file')] },
      400,
      'resource_unverified',
    ]);
    cases.push([
      { rules: [notionRule(NOTION_A), drive(DOC, 'folder')] },
      400,
      'resource_unverified',
    ]);
    const syntaxOnly = 15;
    for (const [index, [body, status, error]] of cases.entries()) {
      const before = tableSnapshot();
      const calls = google.toolCalls.length;
      const response = await session.save(body as Record<string, unknown>);
      expect([response.status, await response.json()], JSON.stringify(body)).toEqual([
        status,
        { error },
      ]);
      const after = tableSnapshot();
      expect(after.rules).toEqual(before.rules);
      expect(after.sessions).toEqual(before.sessions);
      expect(after.approvals).toEqual(before.approvals);
      // Host routes issue a fresh ticket per save; every earlier ticket stays unused.
      expect(after.tickets.filter(({ usedAt }) => usedAt !== null)).toEqual(
        before.tickets.filter(({ usedAt }) => usedAt !== null),
      );
      if (index < syntaxOnly) expect(google.toolCalls.length).toBe(calls);
    }
    // The same session accepts a valid save afterwards.
    expect((await session.save({ rules: [notionRule(NOTION_A), drive(DOC)] })).status).toBeLessThan(
      300,
    );
  });

  it('accepts JSON-text-only metadata and verifies legacy Drive payloads', async () => {
    const session = await route.setup();
    google.responseMode = 'text';
    const response = await session.save({
      adapterId: 'gdrive',
      rules: [{ selector: drive(DOC).selector }],
    });
    expect(response.status).toBeLessThan(300);
    expect(sessionRules(session.sessionId()).map(({ selector }) => selector.resourceId)).toContain(
      DOC,
    );
    const rejected = await session.save({
      adapterId: 'gdrive',
      rules: [{ selector: drive(TITLE).selector }],
    });
    expect(rejected.status).toBe(400);
  });

  it.runIf(route.edits)(
    'replaces whole sessions on unified saves and only one adapter on legacy saves (D6)',
    async () => {
      const session = await route.setup();
      expect(
        (await session.save({ rules: [notionRule(NOTION_A), drive(FOLDER, 'folder', 'Folder')] }))
          .status,
      ).toBeLessThan(300);
      const sessionId = session.sessionId();
      const request = async (adapterId: string, selector: object) => {
        const { result } = await session.call('scope_request_expansion', {
          adapterId,
          selector,
          reason: 'expand',
        });
        expect(result.structuredContent?.status).toBe('PENDING_USER_APPROVAL');
      };
      const pendingBy = (adapterId: string) =>
        app.db
          .select()
          .from(approvalRequests)
          .where(
            and(
              eq(approvalRequests.sessionId, sessionId ?? ''),
              eq(approvalRequests.adapterId, adapterId),
              eq(approvalRequests.status, 'PENDING'),
            ),
          )
          .all();
      await request('gdrive', drive(LOOSE).selector);
      await request('notion', {
        resourceId: NOTION_B,
        resourceType: 'page',
        includeDescendants: false,
      });
      const driveRows = sessionRules(sessionId).filter(({ adapterId }) => adapterId === 'gdrive');

      // Legacy Notion edit: Drive rules and Drive approvals survive; Notion approvals expire.
      const legacy = await session.save({
        adapterId: 'notion',
        rules: [{ selector: notionRule(NOTION_B).selector }],
      });
      expect(legacy.status).toBeLessThan(300);
      expect(sessionRules(sessionId).filter(({ adapterId }) => adapterId === 'gdrive')).toEqual(
        driveRows,
      );
      expect(
        sessionRules(sessionId)
          .filter(({ adapterId }) => adapterId === 'notion')
          .map(({ selector }) => selector.resourceId),
      ).toEqual([NOTION_B]);
      expect(pendingBy('gdrive')).toHaveLength(1);
      expect(pendingBy('notion')).toHaveLength(0);

      // Legacy Drive edit replaces only Drive rules and expires only Drive approvals.
      await request('notion', {
        resourceId: NOTION_A,
        resourceType: 'page',
        includeDescendants: false,
      });
      const legacyDrive = await session.save({
        adapterId: 'gdrive',
        rules: [{ selector: drive(CASE_B).selector }],
      });
      expect(legacyDrive.status).toBeLessThan(300);
      expect(
        sessionRules(sessionId)
          .map(({ adapterId, selector }) => `${adapterId}:${selector.resourceId}`)
          .sort(),
      ).toEqual([`gdrive:${CASE_B}`, `notion:${NOTION_B}`]);
      expect(pendingBy('gdrive')).toHaveLength(0);
      expect(pendingBy('notion')).toHaveLength(1);

      // A unified save replaces the whole session and expires every pending approval.
      await request('gdrive', drive(LOOSE).selector);
      const unified = await session.save({ rules: [notionRule(NOTION_A)] });
      expect(unified.status).toBeLessThan(300);
      expect(sessionRules(sessionId).map(({ adapterId }) => adapterId)).toEqual(['notion']);
      expect(pendingBy('gdrive')).toHaveLength(0);
      expect(pendingBy('notion')).toHaveLength(0);
    },
  );
});

describe('GET /api/bind preload', () => {
  it('isolates existingRules by user, binding kind and external key', async () => {
    const key = 'v1.identical-external-key';
    const claude = await bindTicket(app.fetch, token, key, 'com.anthropic/session');
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: {
              ticket: claude,
              rules: [notionRule(NOTION_A), drive(DOC, 'file', 'Claude Doc')],
            },
          }),
        )
      ).status,
    ).toBe(200);
    const chatgpt = await bindTicket(app.fetch, token, key, 'openai/session');
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: { ticket: chatgpt, rules: [drive(CASE_A, 'file', 'ChatGPT Doc')] },
          }),
        )
      ).status,
    ).toBe(200);
    const other = await loginOtherHuman(app);
    const otherToken = (await tokensFor(app.fetch, other, `${BASE}/mcp`)).tokens.access_token;
    const otherTicket = await bindTicket(app.fetch, otherToken, key, 'com.anthropic/session');
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(other, {
            body: {
              ticket: otherTicket,
              adapterId: 'notion',
              rules: [{ selector: notionRule(NOTION_B).selector, displayLabel: 'Other' }],
            },
          }),
        )
      ).status,
    ).toBe(200);

    const preload = async (h: typeof admin, bearer: string, metaKey: string) => {
      const ticket = await bindTicket(app.fetch, bearer, key, metaKey);
      const response = await app.fetch(`/api/bind?ticket=${ticket}`, human(h, { method: 'GET' }));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { existingRules: unknown[] };
      expect(JSON.stringify(body)).not.toContain(key);
      return body.existingRules;
    };
    const claudeRules = await preload(admin, token, 'com.anthropic/session');
    expect(claudeRules).toHaveLength(2);
    expect(claudeRules).toEqual(
      expect.arrayContaining([
        { ...notionRule(NOTION_A), displayLabel: NOTION_A },
        drive(DOC, 'file', 'Claude Doc'),
      ]),
    );
    expect(await preload(admin, token, 'openai/session')).toEqual([
      drive(CASE_A, 'file', 'ChatGPT Doc'),
    ]);
    expect(await preload(other, otherToken, 'com.anthropic/session')).toEqual([
      { ...notionRule(NOTION_B), displayLabel: 'Other' },
    ]);
    const fresh = await bindTicket(app.fetch, token, 'v1.unbound-key');
    expect(
      await (await app.fetch(`/api/bind?ticket=${fresh}`, human(admin, { method: 'GET' }))).json(),
    ).toMatchObject({ existingRules: [] });
  });
});

describe('expansion requests and approvals', () => {
  const CONVERSATION = 'v1.expansion-conversation';
  const callTool = (name: string, args: object) =>
    conversationCall(app.fetch, token, CONVERSATION, name, args);
  const request = (adapterId: string, selector: object) =>
    callTool('scope_request_expansion', { adapterId, selector, reason: 'expand please' });
  const nonceOf = async (id: string) =>
    (
      (await (await app.fetch(`/api/approvals/${id}`, human(admin, { method: 'GET' }))).json()) as {
        csrfNonce?: string;
      }
    ).csrfNonce;
  async function decide(id: string, action: 'approve' | 'deny', nonce?: string) {
    return app.fetch(
      `/api/approvals/${id}/${action}`,
      human(admin, { body: { csrfNonce: nonce ?? (await nonceOf(id)) } }),
    );
  }
  const status = (id: string) =>
    app.db.select().from(approvalRequests).where(eq(approvalRequests.id, id)).get()?.status;

  beforeEach(async () => {
    const ticket = await bindTicket(app.fetch, token, CONVERSATION);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: { ticket, rules: [notionRule(NOTION_A), drive(FOLDER, 'folder')] },
          }),
        )
      ).status,
    ).toBe(200);
  });

  it('approves only live-verified Drive resources and enforces per-adapter selectors', async () => {
    for (const [adapterId, selector] of [
      ['gdrive', { resourceId: DOC, resourceType: 'page', includeDescendants: false }],
      ['notion', { resourceId: DOC, resourceType: 'page', includeDescendants: false }],
      ['gdrive', { resourceId: 'root', resourceType: 'folder', includeDescendants: true }],
      ['gdrive', { resourceId: 'ya29.token', resourceType: 'file', includeDescendants: false }],
      ['dropbox', { resourceId: DOC, resourceType: 'file', includeDescendants: false }],
    ] as const) {
      const { result } = await request(adapterId, selector);
      expect(result.structuredContent?.error, `${adapterId} ${selector.resourceId}`).toBe(
        'INVALID_REQUEST',
      );
    }

    // Selector-valid titles and random bearers can be requested but never approved.
    for (const id of [TITLE, BEARER, TRASHED, SHORTCUT]) {
      const { result } = await request('gdrive', drive(id).selector);
      const requestId = result.structuredContent?.requestId as string;
      expect(requestId).toBeTruthy();
      const response = await decide(requestId, 'approve');
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'resource_unverified' });
      expect(status(requestId)).toBe('PENDING');
    }

    const { result } = await request('gdrive', drive(LOOSE).selector);
    const requestId = result.structuredContent?.requestId as string;
    expect(await (await decide(requestId, 'approve')).json()).toEqual({
      ok: true,
      status: 'APPROVED',
      allowed: expect.any(Object),
    });
    expect((await callTool('gdrive_read', { id: LOOSE })).result.isError).toBe(false);

    // A descendants upgrade of an existing rule.
    const narrow = await bindTicket(app.fetch, token, CONVERSATION);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: {
              ticket: narrow,
              rules: [
                {
                  adapterId: 'gdrive',
                  selector: {
                    resourceId: FOLDER,
                    resourceType: 'folder',
                    includeDescendants: false,
                  },
                },
              ],
            },
          }),
        )
      ).status,
    ).toBe(200);
    const upgrade = await request('gdrive', drive(FOLDER, 'folder').selector);
    const upgradeId = upgrade.result.structuredContent?.requestId as string;
    expect((await decide(upgradeId, 'approve')).status).toBe(200);
    const sessionId = app.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.externalKey, CONVERSATION))
      .get()?.id;
    expect(sessionRules(sessionId).map(({ selector }) => selector)).toEqual([
      { resourceId: FOLDER, resourceType: 'folder', includeDescendants: true },
    ]);
  });

  it('rejects requests and approvals for disconnected or reauth_required Drive', async () => {
    const { result } = await request('gdrive', drive(LOOSE).selector);
    const beforeDisconnect = result.structuredContent?.requestId as string;
    const nonce = await nonceOf(beforeDisconnect);
    expect((await app.fetch('/api/adapters/gdrive/disconnect', human(admin))).status).toBe(200);
    const closed = await decide(beforeDisconnect, 'approve', nonce);
    expect([closed.status, await closed.json()]).toEqual([409, { error: 'approval_closed' }]);
    expect(status(beforeDisconnect)).toBe('EXPIRED');
    expect((await request('gdrive', drive(LOOSE).selector)).result.structuredContent?.error).toBe(
      'INVALID_REQUEST',
    );

    expect(await connectDrive(app.fetch, admin, google, 'subject-admin')).toBe(
      '/ui/?connected=gdrive',
    );
    const ticket = await bindTicket(app.fetch, token, CONVERSATION);
    await app.fetch(
      '/api/bind',
      human(admin, { body: { ticket, rules: [drive(FOLDER, 'folder')] } }),
    );
    const pending = (await request('gdrive', drive(LOOSE).selector)).result.structuredContent
      ?.requestId as string;
    app.upstream.vault.markReauthRequired(userId, 'gdrive', now);
    const attempts = dispatcher.googleAttempts();
    expect((await request('gdrive', drive(DOC).selector)).result.structuredContent?.error).toBe(
      'INVALID_REQUEST',
    );
    const unavailable = await decide(pending, 'approve');
    expect([unavailable.status, await unavailable.json()]).toEqual([
      409,
      { error: 'adapter_unavailable' },
    ]);
    expect(status(pending)).toBe('PENDING');
    expect((await decide(pending, 'deny')).status).toBe(200);
    expect(dispatcher.googleAttempts()).toBe(attempts);
  });

  it('returns identical opaque denials across services and masks cross-service links', async () => {
    const ticket = await bindTicket(app.fetch, token, CONVERSATION);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: {
              ticket,
              rules: [
                notionRule(NOTION_A),
                drive(FOLDER, 'folder'),
                drive(DOC),
                drive(SHORT),
                drive(UPPER_UUID),
              ],
            },
          }),
        )
      ).status,
    ).toBe(200);
    const denials = [
      await callTool('gdrive_read', { id: LOOSE }),
      await callTool('gdrive_read', { id: '1NoSuChFiLeAbCdEfGhIjKlMn' }),
      await callTool('gdrive_read', { id: TRASHED }),
      await callTool('gdrive_read', { id: SHORTCUT }),
      await callTool('gdrive_read', { id: ERRORED }),
      await callTool('gdrive_read', { id: 'https://example.com/not-drive' }),
      await callTool('notion_fetch', { id: NOTION_HIDDEN }),
      await callTool('notion_fetch', { id: fixtureId(99) }),
    ];
    for (const denial of denials) expect(denial.result).toEqual(opaque);
    // A file moved into the granted folder becomes readable; moved out again it is denied
    // with the same opaque result.
    const movable = google.files.get(CASE_A);
    if (!movable) throw new Error('Missing fixture');
    google.files.set(CASE_A, { ...movable, parentId: FOLDER });
    expect((await callTool('gdrive_read', { id: CASE_A })).result.isError).toBe(false);
    google.files.set(CASE_A, movable);
    expect((await callTool('gdrive_read', { id: CASE_A })).result).toEqual(opaque);

    const notionText = (await callTool('notion_fetch', { id: NOTION_A })).text;
    expect(notionText).toContain(DOC);
    expect(notionText).not.toContain(LOOSE);
    expect(notionText).not.toContain(`/d/${SHORT}/`);
    expect(notionText).not.toContain(UPPER_UUID);
    const driveText = (await callTool('gdrive_read', { id: DOC })).text;
    expect(driveText).toContain(NOTION_A.replaceAll('-', ''));
    expect(driveText).not.toContain(NOTION_HIDDEN.replaceAll('-', ''));
  });
});

describe('consistency with concurrent revocation', () => {
  /** Holds the first matching Drive metadata request until released. */
  function holdMetadata(fileId: string) {
    const held = barrier();
    const reached = barrier();
    dispatcher.gate = async ({ name, args }, phase) => {
      if (phase !== 'before' || name !== 'get_file_metadata' || args.fileId !== fileId) return;
      dispatcher.gate = null;
      reached.release();
      await held.promise;
    };
    return { held, reached };
  }

  it('masks a Drive link whose rule is revoked while the Notion response is in flight', async () => {
    const conversation = 'v1.mask-revoke';
    const ticket = await bindTicket(app.fetch, token, conversation);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, { body: { ticket, rules: [notionRule(NOTION_A), drive(DOC)] } }),
        )
      ).status,
    ).toBe(200);
    const session = app.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.externalKey, conversation))
      .get();
    const docRule = sessionRules(session?.id).find(({ adapterId }) => adapterId === 'gdrive');
    const held = barrier();
    const reached = barrier();
    let armed = true;
    dispatcher.notionGate = async (init) => {
      if (!armed || typeof init?.body !== 'string' || !init.body.includes('tools/call')) return;
      armed = false;
      reached.release();
      await held.promise;
    };
    const pending = conversationCall(app.fetch, token, conversation, 'notion_fetch', {
      id: NOTION_A,
    });
    await reached.promise;
    expect(
      (await app.fetch(`/api/sessions/${session?.id}/rules/${docRule?.id}/revoke`, human(admin)))
        .status,
    ).toBe(200);
    held.release();
    const { result, text } = await pending;
    expect(result.isError).toBe(false);
    expect(text).not.toContain(DOC);
    expect(text).toContain('[masked]');
  });

  it('does not resurrect a host session revoked while a Drive rule is being verified', async () => {
    const conversation = 'v1.revoke-during-verify';
    const first = await bindTicket(app.fetch, token, conversation);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, { body: { ticket: first, rules: [notionRule(NOTION_A)] } }),
        )
      ).status,
    ).toBe(200);
    const sessionId = sessionIdOf('anthropic_session', conversation);
    const ticket = await bindTicket(app.fetch, token, conversation);
    const { held, reached } = holdMetadata(CASE_A);
    const save = app.fetch('/api/bind', human(admin, { body: { ticket, rules: [drive(CASE_A)] } }));
    await reached.promise;
    expect((await app.fetch(`/api/sessions/${sessionId}/revoke`, human(admin))).status).toBe(200);
    held.release();
    const response = await save;
    expect(response.status).toBe(409);
    const row = app.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.id, sessionId ?? ''))
      .get();
    expect(row?.status).toBe('revoked');
    expect(sessionRules(sessionId)).toEqual([]);
    expect(
      app.db
        .select()
        .from(bindTickets)
        .all()
        .find(({ usedAt }) => usedAt === null),
    ).toBeTruthy();
    const read = await conversationCall(app.fetch, token, conversation, 'gdrive_read', {
      id: CASE_A,
    });
    expect(read.result.isError).toBe(true);
  });

  it('does not resurrect a signed session revoked while a Drive rule is being verified', async () => {
    const created = await app.fetch(
      '/api/signed-sessions',
      human(admin, { body: { rules: [notionRule(NOTION_A)] } }),
    );
    const { id, sessionToken } = (await created.json()) as { id: string; sessionToken: string };
    const { held, reached } = holdMetadata(CASE_A);
    const save = app.fetch(
      `/api/sessions/${id}/rules`,
      human(admin, { body: { rules: [drive(CASE_A)] } }),
    );
    await reached.promise;
    expect((await app.fetch(`/api/sessions/${id}/revoke`, human(admin))).status).toBe(200);
    held.release();
    expect((await save).status).toBe(409);
    const row = app.db.select().from(workSessions).where(eq(workSessions.id, id)).get();
    expect(row?.status).toBe('revoked');
    expect(sessionRules(id)).toEqual([]);
    const read = await toolCall('/mcp', token, 'gdrive_read', {
      id: CASE_A,
      session_token: sessionToken,
    });
    expect(read.result.isError).toBe(true);
  });
});

describe('audit logs', () => {
  it('treats base64url JSON objects as token formats in Drive rules and audit logs', async () => {
    const ids = [EY_ID, EW_ID, PADDED_JSON];
    google.addFiles(
      ...ids.map((id) => ({
        id,
        title: 'Drive file',
        mimeType: DOC_MIME,
        parentId: null,
        fileContent: 'Drive content',
      })),
    );
    const session = await hostRoute('audit', 'com.anthropic/session', 'anthropic_session').setup();
    expect(
      (await session.save({ rules: [notionRule(NOTION_A), drive(EY_ID), drive(EW_ID)] })).status,
    ).toBe(200);
    const sessionId = session.sessionId();
    if (!sessionId) throw new Error('Missing session');

    const rules = sessionRules(sessionId);
    const calls = google.toolCalls.length;
    const rejected = await session.save({ rules: [drive(PADDED_JSON)] });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'invalid_selector' });
    expect(sessionRules(sessionId)).toEqual(rules);
    expect(google.toolCalls).toHaveLength(calls);

    app.db
      .insert(sessionScopeRules)
      .values({
        id: 'padded-rule',
        userId,
        sessionId,
        adapterId: 'gdrive',
        selectorType: 'hierarchy',
        selector: drive(PADDED_JSON).selector,
        actions: ['read'],
        displayLabel: 'seeded',
        addedVia: 'initial_bind',
        createdAt: now,
      })
      .run();

    for (const id of ids) {
      expect((await session.call('gdrive_read', { id })).result.isError, id).toBe(false);
    }
    for (const id of ids) {
      const rule = sessionRules(sessionId).find(({ selector }) => selector.resourceId === id);
      const attempts = dispatcher.googleAttempts();
      const response = await app.fetch(
        `/api/sessions/${sessionId}/rules/${rule?.id}/revoke`,
        human(admin),
      );
      expect(response.status, id).toBe(200);
      if (id === PADDED_JSON) expect(dispatcher.googleAttempts()).toBe(attempts);
    }
    expect(sessionRules(sessionId).map(({ adapterId }) => adapterId)).toEqual(['notion']);

    const rows = app.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.userId, userId))
      .orderBy(auditLogs.id)
      .all();
    const allowed = rows.filter(
      ({ tool, decision }) => tool === 'gdrive_read' && decision === 'ALLOW',
    );
    const revoked = rows.filter(
      ({ tool, decision }) => tool === 'scope_revoke' && decision === 'REVOKED',
    );
    const hashed = allowed[2]?.targetId;
    expect(hashed).toMatch(/^gdrive:sha256:[0-9a-f]{16}$/);
    expect(allowed.map(({ targetId }) => targetId)).toEqual([EY_ID, EW_ID, hashed]);
    expect(revoked.map(({ targetId }) => targetId)).toEqual([EY_ID, EW_ID, hashed]);

    const response = await app.fetch('/api/audit?limit=500', human(admin, { method: 'GET' }));
    expect(response.status).toBe(200);
    const api = (await response.json()) as { entries: { id: number; targetId: string | null }[] };
    for (const row of rows) {
      expect(api.entries.find(({ id }) => id === row.id)?.targetId).toBe(row.targetId);
    }
    expect(JSON.stringify({ rows, api })).not.toContain(PADDED_JSON);
  });

  it('stores verified Drive IDs verbatim only on live ALLOW and live-proven REVOKED', async () => {
    const conversation = 'v1.audit-conversation';
    const callTool = (name: string, args: object) =>
      conversationCall(app.fetch, token, conversation, name, args);
    const ticket = await bindTicket(app.fetch, token, conversation);
    expect(
      (
        await app.fetch(
          '/api/bind',
          human(admin, {
            body: {
              ticket,
              rules: [notionRule(NOTION_A), drive(DOC, 'file', 'Secret Label'), drive(SHORT)],
            },
          }),
        )
      ).status,
    ).toBe(200);
    const session = app.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.externalKey, conversation))
      .get();
    if (!session) throw new Error('Missing session');
    // A pre-existing, never-verified Drive rule seeded directly in SQLite.
    const seededId = 'UnverifiedSeededRule01';
    app.db
      .insert(sessionScopeRules)
      .values({
        id: 'seeded-rule',
        userId,
        sessionId: session.id,
        adapterId: 'gdrive',
        selectorType: 'hierarchy',
        selector: { resourceId: seededId, resourceType: 'file', includeDescendants: false },
        actions: ['read'],
        displayLabel: 'seeded',
        addedVia: 'initial_bind',
        createdAt: now,
      })
      .run();

    expect((await callTool('gdrive_read', { id: DOC })).result.isError).toBe(false);
    expect((await callTool('gdrive_read', { id: SHORT })).result.isError).toBe(false);
    expect((await callTool('gdrive_read', { id: LOOSE })).result.isError).toBe(true);
    expect((await callTool('notion_fetch', { id: NOTION_A })).result.isError).toBe(false);
    const pending = await callTool('scope_request_expansion', {
      adapterId: 'gdrive',
      selector: drive(CASE_A).selector,
      reason: 'Confidential reason text',
    });
    const requestId = pending.result.structuredContent?.requestId as string;
    const detail = (await (
      await app.fetch(`/api/approvals/${requestId}`, human(admin, { method: 'GET' }))
    ).json()) as {
      csrfNonce: string;
    };
    expect(
      (
        await app.fetch(
          `/api/approvals/${requestId}/approve`,
          human(admin, { body: { csrfNonce: detail.csrfNonce } }),
        )
      ).status,
    ).toBe(200);
    const denied = await callTool('scope_request_expansion', {
      adapterId: 'gdrive',
      selector: drive(LOOSE).selector,
      reason: 'deny me',
    });
    const deniedId = denied.result.structuredContent?.requestId as string;
    const deniedDetail = (await (
      await app.fetch(`/api/approvals/${deniedId}`, human(admin, { method: 'GET' }))
    ).json()) as {
      csrfNonce: string;
    };
    await app.fetch(
      `/api/approvals/${deniedId}/deny`,
      human(admin, { body: { csrfNonce: deniedDetail.csrfNonce } }),
    );

    const ruleId = (resourceId: string) =>
      sessionRules(session.id).find(({ selector }) => selector.resourceId === resourceId)?.id;
    const revoke = (id: string | undefined) =>
      app.fetch(`/api/sessions/${session.id}/rules/${id}/revoke`, human(admin));
    expect((await revoke(ruleId(DOC))).status).toBe(200);
    expect((await revoke('seeded-rule')).status).toBe(200);
    expect((await revoke(ruleId(SHORT))).status).toBe(200);
    // A revocation while Drive is inactive is local and hashed.
    app.upstream.vault.markReauthRequired(userId, 'gdrive', now);
    const attempts = dispatcher.googleAttempts();
    expect((await revoke(ruleId(CASE_A))).status).toBe(200);
    expect(dispatcher.googleAttempts()).toBe(attempts);
    expect((await app.fetch(`/api/sessions/${session.id}/revoke`, human(admin))).status).toBe(200);

    const rows = app.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.userId, userId))
      .orderBy(auditLogs.id)
      .all();
    const find = (tool: string, decision: string, index = 0) =>
      rows.filter((row) => row.tool === tool && row.decision === decision)[index]?.targetId;
    const hashed = /^gdrive:sha256:[0-9a-f]{16}$/;
    expect(find('gdrive_read', 'ALLOW')).toBe(DOC);
    expect(find('gdrive_read', 'ALLOW', 1)).toMatch(hashed);
    expect(find('gdrive_read', 'DENY')).toMatch(hashed);
    expect(find('notion_fetch', 'ALLOW')).toBe(NOTION_A);
    expect(find('scope_request_expansion', 'PENDING')).toMatch(hashed);
    expect(find('scope_request_expansion', 'APPROVED')).toMatch(hashed);
    expect(find('scope_request_expansion', 'DENY')).toMatch(hashed);
    const revoked = rows.filter((row) => row.tool === 'scope_revoke');
    expect(revoked.map(({ targetId }) => targetId)).toEqual([
      DOC,
      expect.stringMatching(hashed),
      expect.stringMatching(hashed),
      expect.stringMatching(hashed),
      null,
    ]);

    const api = (await (
      await app.fetch('/api/audit?limit=500', human(admin, { method: 'GET' }))
    ).json()) as {
      entries: { id: number; targetId: string | null }[];
    };
    for (const row of rows) {
      expect(api.entries.find(({ id }) => id === row.id)?.targetId).toBe(row.targetId);
    }
    const serialized = JSON.stringify({ rows, api });
    for (const secret of [
      'Secret Label',
      'Confidential reason text',
      'Drive Doc',
      seededId,
      CASE_A,
      LOOSE,
      SHORT,
      google.clientSecret,
      token,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
