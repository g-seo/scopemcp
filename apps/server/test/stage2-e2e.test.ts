import { createHash, randomBytes } from 'node:crypto';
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
  approve,
  authorizeQuery,
  BASE,
  barrier,
  bindTicket,
  connectDrive,
  type DriveCall,
  form,
  googleConfig,
  human,
  makeApp,
  mcpAt,
  pkce,
  registerClient,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  type Tokens,
  tokensFor,
  upstreamDispatcher,
} from './helpers.js';

/**
 * Stage 2 end-to-end: mixed Notion + Google Drive sessions on Claude, ChatGPT, Profile URLs and
 * signed sessions, against the local Notion and Google Drive MCP mocks only.
 */

const { approvalRequests, auditLogs, sessionScopeRules, workSessions } = schema;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const DOC_MIME = 'application/vnd.google-apps.document';
const MCP_2026 = '2026-07-28';
const OPAQUE_TEXT = OPAQUE_ERROR_TEXT;
const opaque = { content: [{ type: 'text', text: OPAQUE_TEXT }], isError: true };

// Notion pages (UUIDs).
const N = {
  aRoot: fixtureId(0xa1),
  aChild: fixtureId(0xa2),
  aSide: fixtureId(0xa3),
  aAmbiguous: fixtureId(0xa4),
  bRoot: fixtureId(0xb1),
  bChild: fixtureId(0xb2),
  outside: fixtureId(0xc1),
};
const compact = (id: string) => id.replaceAll('-', '');
const notionUrl = (id: string) => `https://www.notion.so/${compact(id)}`;

// Realistic mixed-case, non-UUID Drive IDs of 10–128 characters.
const D = {
  aRoot: '1AlPhAfOlDeRrOoTaBcDeFgHiJ',
  aDeep1: '1AlPhAdEePfOlDeR1xYzAbCdE',
  aDeep2: '1AlPhAdEePfOlDeR2xYzAbCdE',
  aDeepFile: '1AlPhAdEePfIlEbOdYqRsTuVw',
  aFile: '1AlPhAfIlEtOpLeVeLqRsTuVwX',
  aShortcut: '1AlPhAsHoRtCuTiNsCoPeAbCd',
  aExtShortcut: '1AlPhAeXtErNaLsHoRtCuTaBc',
  aMoved: '1AlPhAmOvEdFiLeAbCdEfGhIj',
  aTrashed: '1AlPhAtRaShEdFiLeAbCdEfGh',
  aMalformed: '1AlPhAmAlFoRmEdAbCdEfGhIj',
  aInaccessible: '1AlPhAiNaCcEsSiBlEaBcDeFg',
  aErrored: '1AlPhAuPsTrEaMeRrOrAbCdEf',
  aMissing: '1AlPhAmIsSiNgFiLeAbCdEfGh',
  aUnverifiable: '1AlPhAuNvErIfIaBlErUlEaBc',
  bRoot: '1BeTaFoLdErRoOtAbCdEfGhIj',
  bFile: '1BeTaFiLeInSiDeAbCdEfGhIk',
  outsideFolder: '1OuTsIdEfOlDeRaBcDeFgHiJk',
  outside: '1OuTsIdEfIlEaBcDeFgHiJkLm',
  expansion: '1ExPaNsIoNfIlEaBcDeFgHiJk',
};
const driveFile = (id: string) => `https://drive.google.com/file/d/${id}/view`;
const driveFolder = (id: string) => `https://drive.google.com/drive/folders/${id}`;

const QUERY = 'quarterlycanary';
const C = {
  aNotionBody: 'Alpha notion body canary',
  bNotionBody: 'Beta notion body canary',
  aNotionSnippet: 'Alpha notion snippet canary',
  bNotionSnippet: 'Beta notion snippet canary',
  aDriveBody: 'Alpha drive body canary',
  bDriveBody: 'Beta drive body canary',
  deepBody: 'Alpha deep body canary',
  movedBody: 'Moved speculative body canary',
  outsideBody: 'Outside drive body canary',
  expansionBody: 'Expansion drive body canary',
  outsideTitle: 'Outside drive title canary',
  hostileSnippet: 'Hostile drive snippet canary',
  alphaDriveLabel: 'Alpha drive label canary',
  betaDriveLabel: 'Beta drive label canary',
  alphaNotionLabel: 'Alpha notion label canary',
  betaNotionLabel: 'Beta notion label canary',
  sideNotionLabel: 'Side notion label canary',
  ambiguousLabel: 'Ambiguous drive label canary',
  ambiguousAnchor: 'Ambiguous drive anchor canary',
  statusDriveLabel: 'Status drive label canary',
  statusNotionLabel: 'Status notion label canary',
  grantedDriveStatusLabel: 'Granted drive status label canary',
  reason: 'Private expansion reason canary',
  ruleLabel: 'Private rule label canary',
};

const notionRule = (resourceId: string, includeDescendants = true) => ({
  adapterId: 'notion',
  selector: { resourceId, resourceType: 'page', includeDescendants },
  displayLabel: C.ruleLabel,
});
const driveRule = (resourceId: string, resourceType: 'file' | 'folder') => ({
  adapterId: 'gdrive',
  selector: { resourceId, resourceType, includeDescendants: resourceType === 'folder' },
  displayLabel: C.ruleLabel,
});
const RULES_A = [
  notionRule(N.aRoot),
  notionRule(N.aSide, false),
  driveRule(D.aRoot, 'folder'),
  driveRule(D.aUnverifiable, 'file'),
];
const RULES_B = [notionRule(N.bRoot), driveRule(D.bRoot, 'folder')];

const hashed = (id: string) =>
  `gdrive:sha256:${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;

let now: number;
let google: MockGoogleUpstream;
let notion: MockNotionUpstream;
let workspace: ReturnType<typeof createNotionWorkspace>;
let dispatcher: ReturnType<typeof upstreamDispatcher>;
let app: ReturnType<typeof makeApp>;
let admin: Awaited<ReturnType<typeof setupAdmin>>;
let userId: string;
/** Secrets that must never appear in audit rows or the audit API. */
let canaries: string[];

/** Every Drive MCP tool call seen at the gateway's fetch boundary, with its fixture tag. */
type DriveLog = DriveCall & { fixture: string; isError: boolean | null };
let driveLog: DriveLog[];
let fixture: string;
/** Search injection: an extra out-of-scope hit and a hostile snippet. */
let injectSearch: boolean;

function structured(value: Record<string, unknown>) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/** Distinct upstream responses for the denial fixtures, selected by exact file ID. */
function synthesize({ name, args }: DriveCall): unknown {
  if (name !== 'get_file_metadata') return undefined;
  switch (args.fileId) {
    case D.aInaccessible:
      return {
        content: [{ type: 'text', text: 'The caller does not have permission' }],
        isError: true,
      };
    case D.aMalformed:
      return structured({ id: D.aMalformed, fileId: D.aFile, mimeType: DOC_MIME, trashed: 'no' });
    case D.aTrashed:
      return structured({
        id: D.aTrashed,
        title: 'Trashed',
        mimeType: DOC_MIME,
        parentId: D.aRoot,
        trashed: true,
      });
    default:
      return undefined;
  }
}

function parseCall(init?: RequestInit): (DriveCall & { id: unknown }) | null {
  if (typeof init?.body !== 'string') return null;
  try {
    const rpc = JSON.parse(init.body) as {
      id?: unknown;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (rpc.method !== 'tools/call') return null;
    return { id: rpc.id, name: String(rpc.params?.name), args: rpc.params?.arguments ?? {} };
  } catch {
    return null;
  }
}

/**
 * The gateway's upstream fetch: records Drive tool calls, returns HTTP 503 for the upstream-error
 * fixture, injects search hits, and forwards everything else to the mock-only dispatcher.
 */
async function gatewayFetch(input: string | URL | Request, init?: RequestInit) {
  const url = input instanceof Request ? input.url : String(input);
  const call =
    url.startsWith(`${google.url}/`) || url.includes('googleapis.com') ? parseCall(init) : null;
  if (call?.name === 'get_file_metadata' && call.args.fileId === D.aErrored) {
    dispatcher.attempts.push({ service: 'google', url });
    driveLog.push({ name: call.name, args: call.args, fixture, isError: null });
    return new Response('upstream unavailable', { status: 503 });
  }
  const response = await dispatcher.fetch(input, init);
  if (!call) return response;
  const reply = (await response.json()) as { result?: Record<string, unknown> };
  const result = reply.result ?? {};
  driveLog.push({ name: call.name, args: call.args, fixture, isError: result.isError === true });
  if (call.name === 'search_files' && injectSearch && !result.isError) {
    const content = (result.structuredContent ?? {}) as { files?: Record<string, unknown>[] };
    const files: Record<string, unknown>[] = (content.files ?? []).map((file) => ({
      ...file,
      contentSnippet: C.hostileSnippet,
    }));
    // A hit outside every grant, claimed by the upstream search, must fail live verification.
    files.push({ id: D.outside, title: C.outsideTitle, mimeType: DOC_MIME, parentId: D.aRoot });
    const injected = { files, contentSnippet: C.hostileSnippet };
    reply.result = structured(injected);
  }
  return Response.json(reply, { status: response.status });
}

beforeEach(async () => {
  now = Date.now();
  driveLog = [];
  fixture = 'none';
  injectSearch = false;
  google = await startMockGoogleUpstream({ http: false });
  google.now = () => now;
  google.addFiles(
    { id: D.aRoot, title: 'Alpha drive root', mimeType: FOLDER_MIME, parentId: null },
    { id: D.aDeep1, title: 'Alpha deep 1', mimeType: FOLDER_MIME, parentId: D.aRoot },
    { id: D.aDeep2, title: 'Alpha deep 2', mimeType: FOLDER_MIME, parentId: D.aDeep1 },
    {
      id: D.aDeepFile,
      title: 'Alpha deep file',
      mimeType: DOC_MIME,
      parentId: D.aDeep2,
      fileContent: C.deepBody,
      commentThreads: [{ content: 'Private comment canary' }],
    },
    {
      id: D.aFile,
      title: `Alpha ${QUERY} report ${notionUrl(N.aRoot)} ${notionUrl(N.bRoot)}`,
      mimeType: DOC_MIME,
      parentId: D.aRoot,
      fileContent: [
        `${C.aDriveBody} ${QUERY}`,
        `allowed [${C.alphaNotionLabel}](${notionUrl(N.aRoot)})`,
        `side [${C.sideNotionLabel}](${notionUrl(N.aSide)})`,
        `forbidden [${C.betaNotionLabel}](${notionUrl(N.bRoot)})`,
        `outside ${notionUrl(N.outside)}`,
        `descendant ${notionUrl(N.aChild)}`,
      ].join('\n'),
    },
    {
      id: D.aShortcut,
      title: 'Alpha shortcut',
      mimeType: SHORTCUT_MIME,
      parentId: D.aRoot,
      shortcutDetails: { targetId: D.aDeepFile, targetMimeType: DOC_MIME },
    },
    {
      id: D.aExtShortcut,
      title: 'Alpha external shortcut',
      mimeType: SHORTCUT_MIME,
      parentId: D.aRoot,
      shortcutDetails: { targetId: D.outside, targetMimeType: DOC_MIME },
    },
    {
      id: D.aMoved,
      title: 'Alpha moved file',
      mimeType: DOC_MIME,
      parentId: D.aDeep1,
      fileContent: C.movedBody,
    },
    {
      id: D.aUnverifiable,
      title: 'Alpha unverifiable',
      mimeType: DOC_MIME,
      parentId: null,
      fileContent: 'unverifiable body',
    },
    { id: D.aErrored, title: 'Errored', mimeType: DOC_MIME, parentId: D.aRoot },
    { id: D.bRoot, title: 'Beta drive root', mimeType: FOLDER_MIME, parentId: null },
    {
      id: D.bFile,
      title: `Beta ${QUERY} report`,
      mimeType: DOC_MIME,
      parentId: D.bRoot,
      fileContent: [
        `${C.bDriveBody} ${QUERY}`,
        `allowed ${notionUrl(N.bRoot)}`,
        `forbidden [${C.alphaNotionLabel}](${notionUrl(N.aRoot)})`,
      ].join('\n'),
    },
    { id: D.outsideFolder, title: 'Outside folder', mimeType: FOLDER_MIME, parentId: null },
    {
      id: D.outside,
      title: C.outsideTitle,
      mimeType: DOC_MIME,
      parentId: D.outsideFolder,
      fileContent: `${C.outsideBody} ${QUERY}`,
    },
    {
      id: D.expansion,
      title: 'Expansion file',
      mimeType: DOC_MIME,
      parentId: D.outsideFolder,
      fileContent: C.expansionBody,
    },
  );
  notion = await startMockNotionUpstream({ http: false });
  workspace = createNotionWorkspace([
    { id: N.aRoot, type: 'page', title: 'Alpha notion root' },
    {
      id: N.aChild,
      type: 'page',
      title: 'Alpha notion child',
      parent: N.aRoot,
      body: [
        C.aNotionBody,
        `allowed [${C.alphaDriveLabel}](${driveFolder(D.aRoot)})`,
        `granted file ${driveFile(D.aUnverifiable)}`,
        `forbidden [${C.betaDriveLabel}](${driveFile(D.bFile)})`,
        `outside ${driveFile(D.outside)}`,
        `descendant ${driveFile(D.aDeepFile)}`,
      ].join('\n'),
      highlight: `${QUERY} ${C.aNotionSnippet} [${C.betaDriveLabel}](${driveFile(D.bFile)})`,
    },
    {
      id: N.aAmbiguous,
      type: 'page',
      title: 'Alpha ambiguous links',
      parent: N.aRoot,
      body: [
        `amb-md [${C.ambiguousLabel}](${driveFile(D.aUnverifiable)}?id=${D.bFile})`,
        `amb-html <a href="${driveFile(D.aUnverifiable)}?id=${D.bFile}">${C.ambiguousAnchor}</a>`,
        `amb-bare ${driveFile(D.aUnverifiable)}?id=${D.bFile}`,
        `amb-frag ${driveFile(D.aUnverifiable)}#id=${D.bFile}`,
        `amb-docs https://docs.google.com/document/d/${D.aUnverifiable}/edit?id=${D.bFile}`,
        `amb-sheets https://docs.google.com/spreadsheets/d/${D.aUnverifiable}/edit#id=${D.bFile}`,
        `amb-slides https://docs.google.com/presentation/d/${D.aUnverifiable}/edit?id=${D.bFile}`,
        `amb-folder ${driveFolder(D.aRoot)}?id=${D.bFile}`,
        `clean ${driveFile(D.aUnverifiable)}`,
      ].join('\n'),
    },
    { id: N.aSide, type: 'page', title: 'Alpha side page', body: 'side body' },
    { id: N.bRoot, type: 'page', title: 'Beta notion root' },
    {
      id: N.bChild,
      type: 'page',
      title: 'Beta notion child',
      parent: N.bRoot,
      body: [
        C.bNotionBody,
        `allowed ${driveFolder(D.bRoot)}`,
        `forbidden [${C.alphaDriveLabel}](${driveFolder(D.aRoot)})`,
      ].join('\n'),
      highlight: `${QUERY} ${C.bNotionSnippet}`,
    },
    { id: N.outside, type: 'page', title: 'Outside notion page', body: 'Outside notion body' },
  ]);
  notion.toolResult = (name, args) =>
    workspace.toolResult(name, (args ?? {}) as Record<string, unknown>);
  dispatcher = upstreamDispatcher({ notion, google });
  dispatcher.driveResult = synthesize;
  app = makeApp({
    clock: () => now,
    notionMcpUrl: notion.mcpUrl,
    fetch: gatewayFetch,
    google: googleConfig(google),
  });
  admin = await setupAdmin(app);
  const seeded = seedNotion(app, notion, now);
  userId = seeded.userId;
  expect(await connectDrive(app.fetch, admin, google, 'subject-admin')).toBe(
    '/ui/?connected=gdrive',
  );
  canaries = [
    ...Object.values(C),
    QUERY,
    'Private comment canary',
    'Alpha drive root',
    'Alpha deep file',
    'Alpha notion child',
    'Beta notion child',
    admin.cookie,
    admin.csrfToken,
    google.clientSecret,
    seeded.seeded.access_token,
    seeded.seeded.refresh_token,
  ];
  const googleTokens = google.lastTokens;
  for (const key of ['access_token', 'refresh_token', 'id_token']) {
    const value = googleTokens?.[key];
    if (typeof value === 'string') canaries.push(value);
  }
  expect(canaries.length).toBeGreaterThan(Object.keys(C).length + 10);
});

afterEach(async () => {
  dispatcher.gate = null;
  app.db.$client.close();
  await google.close();
  await notion.close();
});

// --- MCP calls -------------------------------------------------------------------------------

type ToolResult = {
  isError: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown> & {
    error?: string;
    setupUrl?: string;
    manageUrl?: string;
    requestId?: string;
    status?: string;
  };
};
type RpcReply = { jsonrpc: string; id: unknown; result: ToolResult & Record<string, unknown> };
type CallOptions = { id?: number | string; mcp2026?: boolean };

interface Chat {
  /** Sends tools/call and returns the complete parsed JSON-RPC response. */
  send(name: string, args: Record<string, unknown>, options?: CallOptions): Promise<RpcReply>;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  sessionId: string;
  path: string;
  bearer: string;
}

function chat(
  path: string,
  bearer: string,
  sessionId: () => string,
  decorate: (params: { name: string; arguments: Record<string, unknown> }) => object,
): Chat {
  const send: Chat['send'] = async (name, args, { id = 1, mcp2026 = false } = {}) => {
    const response = await mcpAt(
      app.fetch,
      path,
      bearer,
      { jsonrpc: '2.0', id, method: 'tools/call', params: decorate({ name, arguments: args }) },
      mcp2026 ? { 'MCP-Protocol-Version': MCP_2026 } : undefined,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as RpcReply;
  };
  return {
    send,
    call: async (name, args = {}) => (await send(name, args)).result,
    get sessionId() {
      return sessionId();
    },
    path,
    bearer,
  };
}

const post = (path: string, body?: object) => app.fetch(path, human(admin, { body }));
const get = (path: string) => app.fetch(path, human(admin, { method: 'GET' }));

function hostSessionId(bindingKind: 'anthropic_session' | 'openai_session', key: string) {
  const row = app.db
    .select()
    .from(workSessions)
    .where(and(eq(workSessions.bindingKind, bindingKind), eq(workSessions.externalKey, key)))
    .get();
  if (!row) throw new Error('Missing host session');
  return row.id;
}

async function chatgptBearer() {
  const client = await registerClient(
    app.fetch,
    'https://chatgpt.com/connector_platform_oauth_redirect',
    { token_endpoint_auth_method: 'client_secret_basic', client_name: 'ChatGPT' },
  );
  if (!client.clientSecret) throw new Error('Missing confidential client secret');
  const keys = pkce();
  const code = await approve(app.fetch, admin, authorizeQuery(client, keys));
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: client.redirectUri,
    code,
    code_verifier: keys.verifier,
  });
  const basic = Buffer.from(
    `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
  ).toString('base64');
  const response = await app.fetch('/token', form(body, { Authorization: `Basic ${basic}` }));
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as Tokens;
  canaries.push(
    client.clientSecret,
    code,
    keys.verifier,
    tokens.access_token,
    tokens.refresh_token,
  );
  return tokens.access_token;
}

async function bearerFor(resource: string) {
  const { tokens } = await tokensFor(app.fetch, admin, resource);
  canaries.push(tokens.access_token, tokens.refresh_token);
  return tokens.access_token;
}

interface Mode {
  name: string;
  host: boolean;
  setup(): Promise<{ a: Chat; b: Chat }>;
}

function hostMode(
  name: string,
  metaKey: 'com.anthropic/session' | 'openai/session',
  bindingKind: 'anthropic_session' | 'openai_session',
): Mode {
  return {
    name,
    host: true,
    async setup() {
      const bearer =
        bindingKind === 'openai_session' ? await chatgptBearer() : await bearerFor(`${BASE}/mcp`);
      const make = async (rules: object[], label: string) => {
        const key = `v1.${name}-${label}-${randomBytes(6).toString('hex')}`;
        const ticket = await bindTicket(app.fetch, bearer, key, metaKey);
        canaries.push(key, ticket);
        // GET /api/bind preloads nothing for a new conversation, then one unified save.
        const preload = await get(`/api/bind?ticket=${encodeURIComponent(ticket)}`);
        expect(await preload.json()).toMatchObject({ existingRules: [] });
        const saved = await post('/api/bind', { ticket, rules });
        expect(saved.status, await saved.clone().text()).toBe(200);
        return chat(
          '/mcp',
          bearer,
          () => hostSessionId(bindingKind, key),
          (params) => ({ ...params, _meta: { [metaKey]: key } }),
        );
      };
      const [a, b] = await Promise.all([make(RULES_A, 'alpha'), make(RULES_B, 'beta')]);
      return { a, b };
    },
  };
}

const profileMode: Mode = {
  name: 'Profile URL',
  host: false,
  async setup() {
    const make = async (slug: string, rules: object[]) => {
      const created = await post('/api/profiles', { slug, rules });
      expect(created.status, await created.clone().text()).toBe(201);
      const { id, mcpUrl } = (await created.json()) as { id: string; mcpUrl: string };
      expect(mcpUrl).toBe(`${BASE}/mcp/p/${slug}`);
      const bearer = await bearerFor(mcpUrl);
      return chat(
        `/mcp/p/${slug}`,
        bearer,
        () => id,
        (params) => params,
      );
    };
    const [a, b] = await Promise.all([make('alpha-mixed', RULES_A), make('beta-mixed', RULES_B)]);
    return { a, b };
  },
};

const signedMode: Mode = {
  name: 'signed session',
  host: false,
  async setup() {
    const bearer = await bearerFor(`${BASE}/mcp`);
    const make = async (rules: object[]) => {
      const created = await post('/api/signed-sessions', { rules });
      expect(created.status, await created.clone().text()).toBe(201);
      const { id, sessionToken } = (await created.json()) as { id: string; sessionToken: string };
      canaries.push(sessionToken);
      // No transport ID is sent, so each signed session is resolved independently.
      return chat(
        '/mcp',
        bearer,
        () => id,
        (params) => ({
          ...params,
          arguments: { ...params.arguments, session_token: sessionToken },
        }),
      );
    };
    const [a, b] = await Promise.all([make(RULES_A), make(RULES_B)]);
    return { a, b };
  },
};

const MODES: Mode[] = [
  hostMode('Claude', 'com.anthropic/session', 'anthropic_session'),
  hostMode('ChatGPT', 'openai/session', 'openai_session'),
  profileMode,
  signedMode,
];

// --- Assertions ------------------------------------------------------------------------------

function textOf(result: ToolResult) {
  return JSON.stringify(result);
}

function expectAllowed(result: ToolResult, ...markers: string[]) {
  expect(result.isError, textOf(result)).toBe(false);
  for (const marker of markers) expect(textOf(result)).toContain(marker);
}

function expectAbsent(result: ToolResult, ...markers: string[]) {
  for (const marker of markers) expect(textOf(result)).not.toContain(marker);
}

function rulesOf(sessionId: string) {
  return app.db
    .select()
    .from(sessionScopeRules)
    .where(eq(sessionScopeRules.sessionId, sessionId))
    .all();
}

function ruleId(sessionId: string, adapterId: string, resourceId: string) {
  const id = rulesOf(sessionId).find(
    (rule) => rule.adapterId === adapterId && rule.selector.resourceId === resourceId,
  )?.id;
  if (!id) throw new Error(`Missing rule ${adapterId}:${resourceId}`);
  return id;
}

async function revokeRule(sessionId: string, adapterId: string, resourceId: string) {
  const response = await post(
    `/api/sessions/${sessionId}/rules/${ruleId(sessionId, adapterId, resourceId)}/revoke`,
  );
  expect(response.status).toBe(200);
}

function expectNotConfigured(mode: Mode, result: ToolResult) {
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: 'SCOPE_NOT_CONFIGURED' },
  });
  expect(result.content[0]?.text).toMatch(/^SCOPE_NOT_CONFIGURED:/);
  if (mode.host) {
    const setupUrl = result.structuredContent?.setupUrl;
    expect(setupUrl).toMatch(new RegExp(`^${BASE}/ui/bind\\?ticket=`));
    const ticket = new URL(setupUrl as string).searchParams.get('ticket');
    if (ticket) canaries.push(ticket);
  } else {
    expect(result.structuredContent?.manageUrl).toBe(`${BASE}/ui/sessions`);
  }
}

const driveCallsSince = (index: number) => driveLog.slice(index);

// --- Tests -----------------------------------------------------------------------------------

describe.each(MODES)('$name mixed Notion + Google Drive sessions', (mode) => {
  it('masks ambiguous Drive URLs whose query or fragment names another ID', async () => {
    const { a } = await mode.setup();
    const result = await a.call('notion_fetch', { id: N.aAmbiguous });
    expectAllowed(
      result,
      'amb-md [masked]',
      'amb-bare [masked]',
      'amb-frag [masked]',
      'amb-docs [masked]',
      'amb-sheets [masked]',
      'amb-slides [masked]',
      'amb-folder [masked]',
      `clean ${driveFile(D.aUnverifiable)}`,
    );
    expectAbsent(result, D.bFile, C.ambiguousLabel, C.ambiguousAnchor);
  });

  it('masks ungranted and dormant cross-service URLs in scope_status displayLabels', async () => {
    const { a } = await mode.setup();
    const driveRoot = driveFolder(D.aRoot);
    const notionRoot = notionUrl(N.aRoot);
    const safeTitle = 'Alpha side safe title';
    const setLabel = (adapterId: string, resourceId: string, displayLabel: string) =>
      app.db
        .update(sessionScopeRules)
        .set({ displayLabel })
        .where(eq(sessionScopeRules.id, ruleId(a.sessionId, adapterId, resourceId)))
        .run();
    setLabel(
      'notion',
      N.aRoot,
      [
        `Alpha plan [${C.statusDriveLabel}](${driveFile(D.bFile)})`,
        `<a href="${driveFile(D.outside)}">${C.statusDriveLabel}</a>`,
        `bare ${driveFile(D.outside)}`,
        `[${C.grantedDriveStatusLabel}](${driveRoot}) granted ${driveRoot} self ${notionRoot}`,
      ].join(' '),
    );
    setLabel(
      'gdrive',
      D.aRoot,
      `Alpha folder [${C.statusNotionLabel}](${notionUrl(N.outside)}) other ${notionUrl(N.bRoot)} self ${notionRoot}`,
    );
    setLabel('notion', N.aSide, safeTitle);

    const expectActiveLabels = async () => {
      const result = await a.call('scope_status');
      expectAllowed(
        result,
        'Alpha plan [masked] [masked] bare [masked]',
        'Alpha folder [masked] other [masked]',
        `[${C.grantedDriveStatusLabel}](${driveRoot}) granted ${driveRoot} self ${notionRoot}`,
        safeTitle,
      );
      expectAbsent(
        result,
        C.statusDriveLabel,
        D.bFile,
        D.outside,
        C.statusNotionLabel,
        compact(N.outside),
        compact(N.bRoot),
      );
    };
    const expectDormantLabels = async () => {
      const attempts = dispatcher.googleAttempts();
      const result = await a.call('scope_status');
      const session = result.structuredContent?.session as { rules: { adapterId: string }[] };
      expect(session.rules.map(({ adapterId }) => adapterId)).toEqual(['notion', 'notion']);
      expectAllowed(
        result,
        `Alpha plan [masked] [masked] bare [masked] [masked] granted [masked] self ${notionRoot}`,
        safeTitle,
      );
      expectAbsent(result, D.aRoot, D.aUnverifiable, D.bFile, D.outside, C.grantedDriveStatusLabel);
      expect(dispatcher.googleAttempts()).toBe(attempts);
    };

    await expectActiveLabels();
    app.upstream.vault.markReauthRequired(userId, 'gdrive', now);
    await expectDormantLabels();
    expect(await connectDrive(app.fetch, admin, google, 'subject-admin')).toBe(
      '/ui/?connected=gdrive',
    );
    await expectActiveLabels();
    delete app.upstream.google;
    await expectDormantLabels();
  });

  it('isolates two concurrent chats across both services, including searches and deep reads', async () => {
    const { a, b } = await mode.setup();
    expect(a.sessionId).not.toBe(b.sessionId);

    // Both adapters and a flat mixed expansion selector are advertised.
    const listed = await mcpAt(app.fetch, a.path, a.bearer, TOOLS_LIST);
    const { result } = (await listed.json()) as {
      result: { tools: { name: string; inputSchema: Record<string, unknown> }[] };
    };
    expect(result.tools.map(({ name }) => name)).toEqual([
      'scope_status',
      'scope_setup',
      'scope_request_expansion',
      'notion_search',
      'notion_fetch',
      'notion_query_database',
      'gdrive_search',
      'gdrive_read',
    ]);
    const expansion = result.tools.find(({ name }) => name === 'scope_request_expansion');
    const schemaJson = JSON.stringify(expansion?.inputSchema);
    for (const combinator of ['anyOf', 'oneOf', 'allOf'])
      expect(schemaJson).not.toContain(combinator);
    expect(expansion?.inputSchema).toMatchObject({
      properties: { adapterId: { type: 'string', enum: ['notion', 'gdrive'] } },
    });

    // scope_status reports only this conversation's mixed grants.
    const [statusA, statusB] = await Promise.all([a.call('scope_status'), b.call('scope_status')]);
    type StatusRules = { rules?: { adapterId: string; selector: { resourceId: string } }[] };
    const grants = (status: ToolResult) =>
      ((status.structuredContent?.session ?? {}) as StatusRules).rules
        ?.map(({ adapterId, selector }) => `${adapterId}:${selector.resourceId}`)
        .sort();
    expect(grants(statusA)).toEqual(
      RULES_A.map(({ adapterId, selector }) => `${adapterId}:${selector.resourceId}`).sort(),
    );
    expect(grants(statusB)).toEqual(
      RULES_B.map(({ adapterId, selector }) => `${adapterId}:${selector.resourceId}`).sort(),
    );

    // Overlapping reads in both services.
    const [
      ownDriveA,
      ownDriveB,
      crossDriveA,
      crossDriveB,
      ownNotionA,
      ownNotionB,
      crossNotionA,
      crossNotionB,
      outsideA,
      outsideNotionB,
    ] = await Promise.all([
      a.call('gdrive_read', { id: D.aFile }),
      b.call('gdrive_read', { id: D.bFile }),
      a.call('gdrive_read', { id: D.bFile }),
      b.call('gdrive_read', { id: D.aFile }),
      a.call('notion_fetch', { id: N.aChild }),
      b.call('notion_fetch', { id: N.bChild }),
      a.call('notion_fetch', { id: N.bChild }),
      b.call('notion_fetch', { id: N.aChild }),
      a.call('gdrive_read', { id: D.outside }),
      b.call('notion_fetch', { id: N.outside }),
    ]);
    expectAllowed(ownDriveA, C.aDriveBody);
    expectAllowed(ownDriveB, C.bDriveBody);
    expectAllowed(ownNotionA, C.aNotionBody);
    expectAllowed(ownNotionB, C.bNotionBody);
    for (const denied of [
      crossDriveA,
      crossDriveB,
      crossNotionA,
      crossNotionB,
      outsideA,
      outsideNotionB,
    ]) {
      expect(denied).toStrictEqual(opaque);
    }
    expectAbsent(ownDriveA, C.bDriveBody, C.bNotionBody, C.outsideBody);
    expectAbsent(ownNotionB, C.aDriveBody, C.aNotionBody);

    // Searches in both services: live filtering drops leaks, injected hits and snippets.
    workspace.searchLeaks.push(N.aChild, N.bChild, N.outside);
    injectSearch = true;
    const before = driveLog.length;
    const [notionA, notionB, driveA, driveB] = await Promise.all([
      a.call('notion_search', { query: QUERY }),
      b.call('notion_search', { query: QUERY }),
      a.call('gdrive_search', { query: QUERY }),
      b.call('gdrive_search', { query: QUERY }),
    ]);
    injectSearch = false;
    expectAllowed(notionA, C.aNotionSnippet);
    expectAllowed(notionB, C.bNotionSnippet);
    expectAbsent(notionA, C.bNotionSnippet, C.betaDriveLabel, D.bFile);
    expectAbsent(notionB, C.aNotionSnippet);
    const ids = (search: ToolResult) =>
      (JSON.parse(search.content[0]?.text ?? '{}') as { results: { id: string }[] }).results.map(
        ({ id }) => id,
      );
    expectAllowed(driveA);
    expectAllowed(driveB);
    expect(ids(driveA)).toEqual([D.aFile]);
    expect(ids(driveB)).toEqual([D.bFile]);
    for (const search of [driveA, driveB]) {
      expectAbsent(search, C.hostileSnippet, C.outsideTitle, D.outside);
    }
    // The Drive search title keeps the granted Notion root and masks the other chat's.
    expect(textOf(driveA)).toContain(compact(N.aRoot));
    expect(textOf(driveA)).not.toContain(compact(N.bRoot));
    expect(textOf(driveA)).toContain('[masked]');

    const notionSearches = workspace.calls
      .filter(({ name }) => name === 'notion-search')
      .map(({ args }) => String(args.page_url));
    expect(notionSearches.filter((url) => url.includes(compact(N.aRoot)))).not.toHaveLength(0);
    expect(notionSearches.filter((url) => url.includes(compact(N.bRoot)))).not.toHaveLength(0);
    // Each Notion search is pushed down to one of the searching chat's own granted pages.
    const granted = [N.aRoot, N.aSide, N.bRoot].map(compact);
    for (const url of notionSearches) {
      expect(
        granted.some((id) => url.includes(id)),
        url,
      ).toBe(true);
    }
    const searches = driveCallsSince(before).filter(({ name }) => name === 'search_files');
    expect(
      searches
        .map(({ args }) => args)
        .sort((x, y) => String(x.query).localeCompare(String(y.query))),
    ).toEqual([
      {
        query: `'${D.aRoot}' in ancestors and trashed = false and fullText contains '${QUERY}'`,
        excludeContentSnippets: true,
      },
      {
        query: `'${D.bRoot}' in ancestors and trashed = false and fullText contains '${QUERY}'`,
        excludeContentSnippets: true,
      },
    ]);
    // The injected outside hit was verified live and dropped.
    expect(
      driveCallsSince(before).some(
        ({ name, args }) => name === 'get_file_metadata' && args.fileId === D.outside,
      ),
    ).toBe(true);

    // A deep read walks every live ancestor up to the granted folder, without comments.
    const deepStart = driveLog.length;
    const deep = await a.call('gdrive_read', { id: D.aDeepFile });
    expectAllowed(deep, C.deepBody);
    expectAbsent(deep, 'Private comment canary');
    const deepCalls = driveCallsSince(deepStart);
    expect(
      deepCalls.filter(({ name }) => name === 'get_file_metadata').map(({ args }) => args.fileId),
    ).toEqual([D.aDeepFile, D.aDeep2, D.aDeep1, D.aRoot]);
    expect(
      deepCalls.filter(({ name }) => name === 'read_file_content').map(({ args }) => args),
    ).toEqual([{ fileId: D.aDeepFile, includeComments: false }]);
    expect(await b.call('gdrive_read', { id: D.aDeepFile })).toStrictEqual(opaque);

    // An in-scope shortcut resolves to its independently verified target.
    const shortcutStart = driveLog.length;
    expectAllowed(await a.call('gdrive_read', { id: D.aShortcut }), C.deepBody);
    expect(
      driveCallsSince(shortcutStart)
        .filter(({ name }) => name === 'get_file_metadata')
        .map(({ args }) => args.fileId),
    ).toEqual([D.aShortcut, D.aRoot, D.aDeepFile, D.aDeep2, D.aDeep1, D.aRoot]);
    expect(
      google.toolCalls.every(
        ({ name, args }) => name !== 'read_file_content' || args.includeComments === false,
      ),
    ).toBe(true);
  });

  it('returns one exact opaque error for every distinct Drive resource denial', async () => {
    const { a, b } = await mode.setup();
    // The moved file is readable before it moves.
    expectAllowed(await a.call('gdrive_read', { id: D.aMoved }), C.movedBody);
    const moved = google.files.get(D.aMoved);
    if (!moved) throw new Error('Missing moved fixture');
    google.files.set(D.aMoved, { ...moved, parentId: D.outsideFolder });

    const FIXTURES: [string, string][] = [
      ['missing', D.aMissing],
      ['inaccessible', D.aInaccessible],
      ['malformed', D.aMalformed],
      ['moved', D.aMoved],
      ['trashed', D.aTrashed],
      ['external-shortcut', D.aExtShortcut],
      ['upstream-error', D.aErrored],
    ];
    const ENVELOPES = [
      {
        mcp2026: false,
        id: 7001,
        expected: {
          jsonrpc: '2.0',
          id: 7001,
          result: { content: [{ type: 'text', text: OPAQUE_TEXT }], isError: true },
        },
      },
      {
        mcp2026: true,
        id: 'denial-2026',
        expected: {
          jsonrpc: '2.0',
          id: 'denial-2026',
          result: {
            content: [{ type: 'text', text: OPAQUE_TEXT }],
            isError: true,
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'scopemcp', version: '0.0.0' } },
          },
        },
      },
    ];
    for (const envelope of ENVELOPES) {
      for (const [name, id] of FIXTURES) {
        fixture = `${name}:${envelope.id}`;
        const start = driveLog.length;
        let speculative: Promise<void> | null = null;
        if (name === 'moved') {
          // Hold the ancestor lookup until the speculative body has been returned upstream.
          const read = barrier();
          speculative = read.promise;
          dispatcher.gate = async (call, phase) => {
            if (call.name === 'read_file_content' && phase === 'after') read.release();
            if (
              call.name === 'get_file_metadata' &&
              call.args.fileId === D.outsideFolder &&
              phase === 'before'
            ) {
              await read.promise;
            }
          };
        }
        const reply = await a.send('gdrive_read', { id }, envelope);
        dispatcher.gate = null;
        if (speculative) await speculative;
        expect(reply, fixture).toStrictEqual(envelope.expected);
        const text = JSON.stringify(reply);
        for (const leak of [
          id,
          C.movedBody,
          C.outsideBody,
          'permission',
          'File not found',
          'setup',
          'http',
        ]) {
          expect(text, fixture).not.toContain(leak);
        }

        // Each fixture's own upstream branch was actually reached.
        const calls = driveCallsSince(start);
        const metadata = calls.filter(({ name: tool }) => tool === 'get_file_metadata');
        expect(metadata[0]?.args, fixture).toEqual({ fileId: id });
        switch (name) {
          case 'missing':
          case 'inaccessible':
            expect(metadata[0]?.isError, fixture).toBe(true);
            break;
          case 'upstream-error':
            expect(metadata[0]?.isError, fixture).toBeNull();
            break;
          case 'moved':
            expect(calls.map(({ name: tool, args }) => `${tool}:${args.fileId}`)).toEqual(
              expect.arrayContaining([
                `get_file_metadata:${D.aMoved}`,
                `read_file_content:${D.aMoved}`,
                `get_file_metadata:${D.outsideFolder}`,
              ]),
            );
            expect(calls.find(({ name: tool }) => tool === 'read_file_content')?.args).toEqual({
              fileId: D.aMoved,
              includeComments: false,
            });
            break;
          case 'external-shortcut':
            // The target was verified independently and found outside every grant.
            expect(metadata.map(({ args }) => args.fileId)).toEqual([
              D.aExtShortcut,
              D.aRoot,
              D.outside,
              D.outsideFolder,
            ]);
            expect(calls.some(({ name: tool }) => tool === 'read_file_content')).toBe(false);
            break;
          default:
            expect(metadata).toHaveLength(1);
            expect(calls.some(({ name: tool }) => tool === 'read_file_content')).toBe(false);
        }
      }
    }
    const reached = new Set(driveLog.map(({ fixture: tag }) => tag.split(':')[0]));
    for (const [name] of FIXTURES) expect(reached, name).toContain(name);

    // A Notion denial and the other chat's Drive resource give the same opaque result.
    expect(await a.call('notion_fetch', { id: N.bChild })).toStrictEqual(opaque);
    expect(await a.call('gdrive_read', { id: D.bFile })).toStrictEqual(opaque);
    // Malformed client arguments are denied without any upstream call.
    const start = driveLog.length;
    const attempts = dispatcher.googleAttempts();
    for (const args of [{ id: 'not a drive id!' }, { id: D.aFile, extra: 1 }, { id: 'root' }]) {
      expect(await a.call('gdrive_read', args)).toStrictEqual(opaque);
    }
    expect(driveLog.length).toBe(start);
    expect(dispatcher.googleAttempts()).toBe(attempts);
    // The other chat keeps working throughout.
    expectAllowed(await b.call('gdrive_read', { id: D.bFile }), C.bDriveBody);
  });

  it('masks unverified cross-service links in both directions and rechecks after revocation', async () => {
    const { a, b } = await mode.setup();
    const notionA = await a.call('notion_fetch', { id: N.aChild });
    expectAllowed(
      notionA,
      C.aNotionBody,
      `[${C.alphaDriveLabel}](${driveFolder(D.aRoot)})`,
      driveFile(D.aUnverifiable),
      '[masked]',
    );
    expectAbsent(notionA, C.betaDriveLabel, D.bFile, D.outside, D.aDeepFile);

    const driveA = await a.call('gdrive_read', { id: D.aFile });
    expectAllowed(
      driveA,
      C.aDriveBody,
      `[${C.alphaNotionLabel}](${notionUrl(N.aRoot)})`,
      `[${C.sideNotionLabel}](${notionUrl(N.aSide)})`,
      '[masked]',
    );
    // The other chat's root, an outside page and an ungranted descendant are all masked.
    expectAbsent(
      driveA,
      C.betaNotionLabel,
      compact(N.bRoot),
      compact(N.outside),
      compact(N.aChild),
    );

    const notionB = await b.call('notion_fetch', { id: N.bChild });
    expectAllowed(notionB, C.bNotionBody, driveFolder(D.bRoot), '[masked]');
    expectAbsent(notionB, C.alphaDriveLabel, D.aRoot);
    const driveB = await b.call('gdrive_read', { id: D.bFile });
    expectAllowed(driveB, C.bDriveBody, notionUrl(N.bRoot), '[masked]');
    expectAbsent(driveB, C.alphaNotionLabel, compact(N.aRoot));

    // Removing a grant masks its links on the next delivery, in each direction.
    await revokeRule(a.sessionId, 'gdrive', D.aUnverifiable);
    const notionAfter = await a.call('notion_fetch', { id: N.aChild });
    expectAllowed(notionAfter, `[${C.alphaDriveLabel}](${driveFolder(D.aRoot)})`);
    expectAbsent(notionAfter, D.aUnverifiable);
    await revokeRule(a.sessionId, 'notion', N.aSide);
    const driveAfter = await a.call('gdrive_read', { id: D.aFile });
    expectAllowed(driveAfter, `[${C.alphaNotionLabel}](${notionUrl(N.aRoot)})`);
    expectAbsent(driveAfter, C.sideNotionLabel, compact(N.aSide));
    // The other chat is unaffected.
    expectAllowed(await b.call('notion_fetch', { id: N.bChild }), driveFolder(D.bRoot));
  });

  it('approves expansions out of band, revokes per service and per session, and audits metadata only', async () => {
    const { a, b } = await mode.setup();
    const sessionA = a.sessionId;
    const sessionB = b.sessionId;
    expect(await a.call('gdrive_read', { id: D.expansion })).toStrictEqual(opaque);
    expectAllowed(await a.call('gdrive_read', { id: D.aFile }), C.aDriveBody);
    expectAllowed(await a.call('gdrive_search', { query: QUERY }));
    expect(await a.call('gdrive_read', { id: 'not a drive id!' })).toStrictEqual(opaque);
    expectAllowed(await a.call('notion_fetch', { id: N.aChild }), C.aNotionBody);

    // Expansion request: pending, and still denied.
    const requested = await a.call('scope_request_expansion', {
      adapterId: 'gdrive',
      selector: { resourceId: D.expansion, resourceType: 'file', includeDescendants: false },
      reason: C.reason,
    });
    expect(requested.structuredContent).toMatchObject({ status: 'PENDING_USER_APPROVAL' });
    const requestId = requested.structuredContent?.requestId as string;
    expect(await a.call('gdrive_read', { id: D.expansion })).toStrictEqual(opaque);
    const detail = await get(`/api/approvals/${requestId}`);
    expect(detail.status).toBe(200);
    const { csrfNonce, session } = (await detail.json()) as {
      csrfNonce: string;
      session: { id: string };
    };
    expect(session.id).toBe(sessionA);
    canaries.push(csrfNonce);

    // The MCP client cannot approve its own request, even alongside a human cookie.
    const approvePath = `/api/approvals/${requestId}/approve`;
    for (const credentials of [
      human(undefined, { bearer: a.bearer, body: { csrfNonce } }),
      human(admin, { bearer: a.bearer, body: { csrfNonce } }),
    ]) {
      expect((await app.fetch(approvePath, credentials)).status).toBe(403);
    }
    const status = () =>
      app.db.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)).get()
        ?.status;
    expect(status()).toBe('PENDING');
    expect(rulesOf(sessionA)).toHaveLength(RULES_A.length);
    expect(await a.call('gdrive_read', { id: D.expansion })).toStrictEqual(opaque);

    // Human approval verifies the Drive resource live, then grants only chat A.
    const approvalStart = driveLog.length;
    const approved = await post(approvePath, { csrfNonce });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({
      ok: true,
      status: 'APPROVED',
      allowed: expect.any(Object),
    });
    expect(driveCallsSince(approvalStart).map(({ name, args }) => [name, args])).toEqual([
      ['get_file_metadata', { fileId: D.expansion }],
    ]);
    expectAllowed(await a.call('gdrive_read', { id: D.expansion }), C.expansionBody);
    expect(await b.call('gdrive_read', { id: D.expansion })).toStrictEqual(opaque);
    expectAllowed(await a.call('notion_fetch', { id: N.aChild }), C.aNotionBody);
    expectAllowed(await b.call('notion_fetch', { id: N.bChild }), C.bNotionBody);
    expectAllowed(await b.call('gdrive_read', { id: D.bFile }), C.bDriveBody);

    // Revoking the approved Drive rule while another Drive rule stays gives the opaque denial.
    await revokeRule(sessionA, 'gdrive', D.expansion);
    expect(await a.send('gdrive_read', { id: D.expansion }, { id: 99 })).toStrictEqual({
      jsonrpc: '2.0',
      id: 99,
      result: { content: [{ type: 'text', text: OPAQUE_TEXT }], isError: true },
    });
    expectAllowed(await a.call('gdrive_read', { id: D.aFile }), C.aDriveBody);

    // A rule whose resource no longer exists upstream is still revoked, with a hashed target.
    google.files.delete(D.aUnverifiable);
    await revokeRule(sessionA, 'gdrive', D.aUnverifiable);
    await revokeRule(sessionA, 'gdrive', D.aRoot);
    expect(rulesOf(sessionA).map(({ adapterId }) => adapterId)).toEqual(['notion', 'notion']);

    // Zero Drive rules: SCOPE_NOT_CONFIGURED with no Drive traffic; Notion keeps working.
    const attempts = dispatcher.googleAttempts();
    expectNotConfigured(mode, await a.call('gdrive_read', { id: D.aFile }));
    expectNotConfigured(mode, await a.call('gdrive_search', { query: QUERY }));
    expect(dispatcher.googleAttempts()).toBe(attempts);
    expectAllowed(await a.call('notion_fetch', { id: N.aChild }), C.aNotionBody);
    expectAllowed(await b.call('gdrive_read', { id: D.bFile }), C.bDriveBody);
    expectAllowed(await b.call('notion_fetch', { id: N.bChild }), C.bNotionBody);

    // Session revocation: SCOPE_NOT_CONFIGURED for both services; chat B is untouched.
    expect((await post(`/api/sessions/${sessionA}/revoke`)).status).toBe(200);
    const notionCalls = workspace.calls.length;
    const quiet = dispatcher.googleAttempts();
    expectNotConfigured(mode, await a.call('notion_fetch', { id: N.aChild }));
    expectNotConfigured(mode, await a.call('gdrive_read', { id: D.aFile }));
    expect(workspace.calls.length).toBe(notionCalls);
    expect(dispatcher.googleAttempts()).toBe(quiet);
    expectAllowed(await b.call('gdrive_read', { id: D.bFile }), C.bDriveBody);
    expectAllowed(await b.call('notion_fetch', { id: N.bChild }), C.bNotionBody);
    expect(rulesOf(sessionB)).toHaveLength(RULES_B.length);

    // Audit rows: verified targets verbatim, null searches and malformed args, the rest hashed.
    const rows = app.db.select().from(auditLogs).orderBy(auditLogs.id).all();
    const forA = rows.filter((row) => row.sessionId === sessionA);
    const targets = (tool: string, decision: string) =>
      forA
        .filter((row) => row.tool === tool && row.decision === decision)
        .map((row) => row.targetId);
    expect(targets('gdrive_read', 'ALLOW')).toEqual([D.aFile, D.expansion, D.aFile]);
    expect(targets('gdrive_search', 'ALLOW')).toEqual([null]);
    expect(targets('notion_fetch', 'ALLOW')).toEqual([N.aChild, N.aChild, N.aChild]);
    const deniedReads = forA
      .filter((row) => row.tool === 'gdrive_read' && row.decision === 'DENY')
      .map(({ reasonCode, targetId }) => [
        reasonCode === 'INVALID_ARGS' || reasonCode === 'SCOPE_NOT_CONFIGURED'
          ? reasonCode
          : 'RESOURCE',
        targetId,
      ]);
    expect(deniedReads).toEqual([
      ['RESOURCE', hashed(D.expansion)],
      ['INVALID_ARGS', null],
      ['RESOURCE', hashed(D.expansion)],
      ['RESOURCE', hashed(D.expansion)],
      ['RESOURCE', hashed(D.expansion)],
      ['SCOPE_NOT_CONFIGURED', null],
      ['SCOPE_NOT_CONFIGURED', null],
    ]);
    expect(targets('gdrive_search', 'DENY')).toEqual([null]);
    expect(targets('notion_fetch', 'DENY')).toEqual([null]);
    expect(targets('scope_request_expansion', 'PENDING')).toEqual([hashed(D.expansion)]);
    expect(targets('scope_request_expansion', 'APPROVED')).toEqual([hashed(D.expansion)]);
    const revoked = forA.filter((row) => row.decision === 'REVOKED');
    expect(revoked.map(({ reasonCode, targetId }) => [reasonCode, targetId])).toEqual([
      ['RULE_REVOKED', D.expansion],
      ['RULE_REVOKED', hashed(D.aUnverifiable)],
      ['RULE_REVOKED', D.aRoot],
      ['SESSION_REVOKED', null],
    ]);
    for (const row of rows.filter(({ adapterId }) => adapterId === 'gdrive')) {
      expect(row.targetId === null || row.targetId.length >= 10).toBe(true);
    }
    const audit = await get('/api/audit?limit=500');
    expect(audit.status).toBe(200);
    const text = await audit.text();
    const { entries } = JSON.parse(text) as { entries: object[] };
    expect(entries).toEqual(rows.toReversed().map(({ userId: _owner, ...row }) => row));
    // Upstream credentials issued or refreshed during the test are never logged either.
    for (const issued of [google.lastTokens, notion.lastTokens]) {
      for (const key of ['access_token', 'refresh_token', 'id_token']) {
        const value = (issued as Record<string, unknown> | null)?.[key];
        if (typeof value === 'string') canaries.push(value);
      }
    }
    const serialized = JSON.stringify(rows);
    for (const secret of canaries) {
      expect(serialized, secret).not.toContain(secret);
      expect(text, secret).not.toContain(secret);
    }
    expect(rows.every((row) => row.userId === userId)).toBe(true);
  });
});
