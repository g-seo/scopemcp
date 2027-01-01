import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accountKeyHash,
  loadVaultKeyring,
  OPAQUE_ERROR_TEXT,
  SessionResolver,
  schema,
  type VaultKeyring,
} from '@scopemcp/core';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { invalidateAdapterGrants } from '../src/upstream.js';
import {
  BASE,
  barrier,
  bindTicket,
  connectDrive,
  conversationCall,
  googleConfig,
  human,
  loginOtherHuman,
  makeApp,
  mcp,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  tokensFor,
  upstreamDispatcher,
} from './helpers.js';

const { approvalRequests, auditLogs, sessionScopeRules, upstreamCredentials, upstreamOauthStates } =
  schema;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DOC_MIME = 'application/vnd.google-apps.document';
const NOTION_ROOT = fixtureId(1);
const NOTION_EXTRA = fixtureId(2);
// Realistic mixed-case Drive IDs.
const FOLDER = '1FoLdErAbCdEfGhIjKlMnOpQrStUvWx';
const DOC = '1DoCuMeNtAbCdEfGhIjKlMnOpQ_x-9Z';
const FOLDER_2 = '1SeCoNdFoLdErAbCdEfGhIjKlMnOp';
const DOC_2 = '1SeCoNdDoCaBcDeFgHiJkLmNoPqRs';
const LOOSE = '1LoOsEfIlEaBcDeFgHiJkLmNoPqRsT';
const OTHER_FOLDER = '1OtHeRuSeRfOlDeRaBcDeFgHiJkLm';
const DRIVE_LABEL = 'Private Drive Folder Label';
const OTHER_LABEL = 'Other User Drive Label';
const CONVERSATION = 'v1.gdrive-oauth-conversation';
const OTHER_CONVERSATION = 'v1.gdrive-other-user';
const SUBJECT = 'google-subject-admin';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const opaque = { content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }], isError: true };
const driveRule = (resourceId: string, resourceType: string, displayLabel?: string) => ({
  adapterId: 'gdrive',
  selector: { resourceId, resourceType, includeDescendants: resourceType === 'folder' },
  ...(displayLabel === undefined ? {} : { displayLabel }),
});
const notionRule = (resourceId: string, displayLabel = 'Notion Root') => ({
  adapterId: 'notion',
  selector: { resourceId, resourceType: 'page', includeDescendants: true },
  displayLabel,
});

let dir: string;
let keyring: VaultKeyring;
let now: number;
let google: MockGoogleUpstream;
let notion: MockNotionUpstream;

function workspace() {
  return createNotionWorkspace([
    {
      id: NOTION_ROOT,
      type: 'page',
      title: 'Notion Root',
      body: `Linked Drive doc https://drive.google.com/file/d/${DOC}/view and folder https://drive.google.com/drive/folders/${FOLDER}`,
    },
    { id: NOTION_EXTRA, type: 'page', title: 'Notion Extra' },
  ]);
}

function addDriveFiles() {
  google.addFiles(
    { id: FOLDER, title: 'Drive Folder', mimeType: FOLDER_MIME, parentId: null },
    {
      id: DOC,
      title: 'Quarterly Drive Doc',
      mimeType: DOC_MIME,
      parentId: FOLDER,
      fileContent: `Drive body text with notion link https://www.notion.so/${NOTION_ROOT.replaceAll('-', '')}`,
      commentThreads: [{ content: 'SECRET COMMENT THREAD' }],
    },
    { id: FOLDER_2, title: 'Second Folder', mimeType: FOLDER_MIME, parentId: null },
    {
      id: DOC_2,
      title: 'Second Drive Doc',
      mimeType: DOC_MIME,
      parentId: FOLDER_2,
      fileContent: 'second body text',
    },
    { id: LOOSE, title: 'Loose Drive Doc', mimeType: DOC_MIME, parentId: null },
    { id: OTHER_FOLDER, title: 'Other Folder', mimeType: FOLDER_MIME, parentId: null },
  );
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scopemcp-gdrive-'));
  keyring = loadVaultKeyring({ databasePath: join(dir, 'scope.db') });
  now = Date.now();
  google = await startMockGoogleUpstream({ http: false });
  google.now = () => now;
  google.subject = SUBJECT;
  addDriveFiles();
  notion = await startMockNotionUpstream({ http: false });
  const ws = workspace();
  notion.toolResult = (name, args) => ws.toolResult(name, (args ?? {}) as Record<string, unknown>);
});

afterEach(async () => {
  await google.close();
  await notion.close();
  rmSync(dir, { recursive: true, force: true });
});

function start(configured: boolean, cloudProject?: string) {
  const dispatcher = upstreamDispatcher({ notion, google });
  const app = makeApp({
    dbPath: join(dir, 'scope.db'),
    vaultKeyring: keyring,
    clock: () => now,
    notionMcpUrl: notion.mcpUrl,
    fetch: dispatcher.fetch,
    revocationTimeoutMs: 50,
    ...(configured && { google: googleConfig(google, cloudProject) }),
  });
  return { app, dispatcher };
}

type App = ReturnType<typeof start>['app'];
type Human = Awaited<ReturnType<typeof setupAdmin>>;

async function call(
  app: App,
  token: string,
  name: string,
  args: unknown = {},
  conv = CONVERSATION,
) {
  return conversationCall(app.fetch, token, conv, name, args);
}

async function bind(app: App, token: string, h: Human, rules: unknown[], conv = CONVERSATION) {
  const ticket = await bindTicket(app.fetch, token, conv);
  return app.fetch('/api/bind', human(h, { body: { ticket, rules } }));
}

function rulesOf(app: App, userId: string, adapterId?: string) {
  return app.db
    .select()
    .from(sessionScopeRules)
    .where(
      and(
        eq(sessionScopeRules.userId, userId),
        adapterId === undefined ? undefined : eq(sessionScopeRules.adapterId, adapterId),
      ),
    )
    .all();
}

function approvalsOf(app: App, userId: string) {
  return app.db.select().from(approvalRequests).where(eq(approvalRequests.userId, userId)).all();
}

async function requestExpansion(app: App, token: string, adapterId: string, selector: object) {
  return call(app, token, 'scope_request_expansion', { adapterId, selector, reason: 'need it' });
}

/**
 * Connects Notion and Google Drive for the admin and a second user, binds mixed Claude sessions,
 * and leaves pending Drive and Notion approvals plus one closed Drive approval.
 */
async function populate(app: App) {
  const admin = await setupAdmin(app);
  const { userId } = seedNotion(app, notion, now);
  expect(await connectDrive(app.fetch, admin, google, SUBJECT)).toBe('/ui/?connected=gdrive');
  const { tokens } = await tokensFor(app.fetch, admin, `${BASE}/mcp`);
  const token = tokens.access_token;
  expect(
    (
      await bind(app, token, admin, [
        notionRule(NOTION_ROOT),
        driveRule(FOLDER, 'folder', DRIVE_LABEL),
      ])
    ).status,
  ).toBe(200);
  // One closed (denied) Drive approval and pending Drive and Notion approvals.
  const closed = await requestExpansion(app, token, 'gdrive', driveRule(LOOSE, 'file').selector);
  const closedId = closed.result.structuredContent?.requestId;
  const detail = await (
    await app.fetch(`/api/approvals/${closedId}`, human(admin, { method: 'GET' }))
  ).json();
  expect(
    (
      await app.fetch(
        `/api/approvals/${closedId}/deny`,
        human(admin, { body: { csrfNonce: (detail as { csrfNonce: string }).csrfNonce } }),
      )
    ).status,
  ).toBe(200);
  const pendingDrive = await requestExpansion(
    app,
    token,
    'gdrive',
    driveRule(FOLDER_2, 'folder').selector,
  );
  expect(pendingDrive.result.structuredContent?.requestId).toBeTruthy();
  const pendingNotion = await requestExpansion(app, token, 'notion', {
    resourceId: NOTION_EXTRA,
    resourceType: 'page',
    includeDescendants: false,
  });
  expect(pendingNotion.result.structuredContent?.requestId).toBeTruthy();

  const other = await loginOtherHuman(app);
  expect(await connectDrive(app.fetch, other, google, 'google-subject-other')).toBe(
    '/ui/?connected=gdrive',
  );
  google.subject = SUBJECT;
  const otherTokens = (await tokensFor(app.fetch, other, `${BASE}/mcp`)).tokens;
  expect(
    (
      await bind(
        app,
        otherTokens.access_token,
        other,
        [driveRule(OTHER_FOLDER, 'folder', OTHER_LABEL)],
        OTHER_CONVERSATION,
      )
    ).status,
  ).toBe(200);
  const otherPending = await call(
    app,
    otherTokens.access_token,
    'scope_request_expansion',
    { adapterId: 'gdrive', selector: driveRule(LOOSE, 'file').selector, reason: 'other' },
    OTHER_CONVERSATION,
  );
  expect(otherPending.result.structuredContent?.requestId).toBeTruthy();
  return {
    admin,
    userId,
    token,
    other,
    otherToken: otherTokens.access_token,
    pendingDriveId: pendingDrive.result.structuredContent?.requestId as string,
  };
}

describe('Google Drive unconfigured on a populated database (D1, D11)', () => {
  it('keeps dormant Drive grants out of MCP, rejects Drive writes and makes zero Google requests', async () => {
    const first = start(true);
    const state = await populate(first.app);
    const { admin, userId, token } = state;
    // A pending Drive OAuth state with a valid callback, completed only after the restart.
    const begin = await first.app.fetch('/api/adapters/gdrive/connect', human(admin));
    const pendingCallback = await google.authorize(
      ((await begin.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    first.app.db.$client.close();

    const { app, dispatcher } = start(false);
    const googleCounts = { ...google.counts };
    const snapshot = () => ({
      credentials: app.db.select().from(upstreamCredentials).all(),
      states: app.db.select().from(upstreamOauthStates).all(),
      rules: app.db.select().from(sessionScopeRules).all(),
      approvals: app.db.select().from(approvalRequests).all(),
    });
    const initial = snapshot();
    expect(initial.states.filter(({ adapterId }) => adapterId === 'gdrive')).toHaveLength(1);

    const status = await (await app.fetch('/api/status', human(admin, { method: 'GET' }))).json();
    expect(status).toMatchObject({
      adapters: [
        { id: 'notion', configured: true, status: 'active' },
        { id: 'gdrive', displayName: 'Google Drive', configured: false, status: 'not_configured' },
      ],
    });
    expect(JSON.stringify(status)).not.toContain(google.clientSecret);

    expect((await app.fetch('/api/adapters/gdrive/connect', human(admin))).status).toBe(409);
    const disconnect = await app.fetch('/api/adapters/gdrive/disconnect', human(admin));
    expect(disconnect.status).toBe(409);
    const callback = await app.fetch(
      `/api/adapters/gdrive/callback?${new URLSearchParams({ code: pendingCallback.code, state: pendingCallback.state })}`,
      { headers: { Cookie: admin.cookie } },
    );
    expect(callback.headers.get('Location')).toBe('/ui/?connect_error=gdrive');
    expect(snapshot()).toEqual(initial);

    // MCP output never mentions dormant Drive grants.
    const list = await mcp(app.fetch, token, TOOLS_LIST);
    const { result: listed } = (await list.json()) as {
      result: { tools: { name: string; inputSchema: Record<string, unknown> }[] };
    };
    expect(listed.tools.map(({ name }) => name)).toEqual([
      'scope_status',
      'scope_setup',
      'scope_request_expansion',
      'notion_search',
      'notion_fetch',
      'notion_query_database',
    ]);
    expect(
      listed.tools.find(({ name }) => name === 'scope_request_expansion')?.inputSchema,
    ).toMatchObject({ properties: { adapterId: { enum: ['notion'] } } });
    const scopeStatus = await call(app, token, 'scope_status');
    expect(scopeStatus.text).not.toContain(FOLDER);
    expect(scopeStatus.text).not.toContain(DRIVE_LABEL);
    expect(scopeStatus.result.structuredContent).toMatchObject({
      session: { rules: [{ adapterId: 'notion' }] },
    });
    expect(
      (scopeStatus.result.structuredContent as { session: { rules: unknown[] } }).session.rules,
    ).toHaveLength(1);
    for (const [name, args] of [
      ['gdrive_read', { id: DOC }],
      ['gdrive_search', { query: 'Drive' }],
    ] as const) {
      const direct = await call(app, token, name, args);
      expect(direct.result.isError).toBe(true);
      expect(direct.result.structuredContent?.error).toBe('SCOPE_NOT_CONFIGURED');
      expect(direct.text).not.toContain(FOLDER);
    }

    // Notion keeps working, and cross-service masking ignores dormant Drive grants.
    const notionRead = await call(app, token, 'notion_fetch', { id: NOTION_ROOT });
    expect(notionRead.result.isError).toBe(false);
    expect(notionRead.text).not.toContain(DOC);
    expect(notionRead.text).not.toContain(FOLDER);
    expect(notionRead.text).toContain('[masked]');

    // Browsing, expansion and approval stay local.
    const ticket = await bindTicket(app.fetch, token, CONVERSATION);
    const browse = await app.fetch(
      '/api/bind/browse',
      human(admin, { body: { ticket, adapterId: 'gdrive', url: FOLDER } }),
    );
    expect(browse.status).toBe(409);
    expect(
      (
        await app.fetch(
          '/api/sessions/browse',
          human(admin, { body: { adapterId: 'gdrive', url: FOLDER } }),
        )
      ).status,
    ).toBe(409);
    const expansion = await requestExpansion(
      app,
      token,
      'gdrive',
      driveRule(LOOSE, 'file').selector,
    );
    expect(expansion.result.structuredContent?.error).toBe('INVALID_REQUEST');
    const detail = (await (
      await app.fetch(`/api/approvals/${state.pendingDriveId}`, human(admin, { method: 'GET' }))
    ).json()) as { csrfNonce: string };
    const approve = await app.fetch(
      `/api/approvals/${state.pendingDriveId}/approve`,
      human(admin, { body: { csrfNonce: detail.csrfNonce } }),
    );
    expect(approve.status).toBe(409);
    expect(await approve.json()).toEqual({ error: 'adapter_unavailable' });

    // Adding Drive on every write route is rejected without consuming the ticket.
    const before = snapshot();
    const add = await app.fetch(
      '/api/bind',
      human(admin, {
        body: { ticket, rules: [notionRule(NOTION_ROOT), driveRule(LOOSE, 'file')] },
      }),
    );
    expect(add.status).toBe(409);
    expect(await add.json()).toEqual({ error: 'adapter_unavailable' });
    expect(
      (await app.fetch(`/api/bind?ticket=${ticket}`, human(admin, { method: 'GET' }))).status,
    ).toBe(200);
    const relabel = await app.fetch(
      '/api/bind',
      human(admin, {
        body: { ticket, rules: [notionRule(NOTION_ROOT), driveRule(FOLDER, 'folder', 'New')] },
      }),
    );
    expect(relabel.status).toBe(409);
    for (const path of ['/api/profiles', '/api/signed-sessions']) {
      const created = await app.fetch(
        path,
        human(admin, {
          body: {
            slug: 'dormant-copy',
            rules: [notionRule(NOTION_ROOT), driveRule(FOLDER, 'folder', DRIVE_LABEL)],
          },
        }),
      );
      expect(created.status).toBe(409);
    }
    expect(snapshot()).toEqual(before);

    // The preload shows the dormant grant to the human editor, who may retain or remove it.
    const preload = (await (
      await app.fetch(`/api/bind?ticket=${ticket}`, human(admin, { method: 'GET' }))
    ).json()) as { existingRules: unknown[] };
    expect(preload.existingRules).toHaveLength(2);
    expect(preload.existingRules).toEqual(
      expect.arrayContaining([notionRule(NOTION_ROOT), driveRule(FOLDER, 'folder', DRIVE_LABEL)]),
    );
    const driveRow = rulesOf(app, userId, 'gdrive')[0];
    const retain = await app.fetch(
      '/api/bind',
      human(admin, {
        body: {
          ticket,
          rules: [notionRule(NOTION_EXTRA, 'Extra'), driveRule(FOLDER, 'folder', DRIVE_LABEL)],
        },
      }),
    );
    expect(retain.status).toBe(200);
    expect(rulesOf(app, userId, 'gdrive')).toEqual([driveRow]);
    expect(rulesOf(app, userId, 'notion').map(({ selector }) => selector.resourceId)).toEqual([
      NOTION_EXTRA,
    ]);
    const removeTicket = await bindTicket(app.fetch, token, CONVERSATION);
    const remove = await app.fetch(
      '/api/bind',
      human(admin, { body: { ticket: removeTicket, rules: [notionRule(NOTION_ROOT)] } }),
    );
    expect(remove.status).toBe(200);
    expect(rulesOf(app, userId, 'gdrive')).toEqual([]);

    // Retaining dormant rules in a Profile URL session edit, then revoking one locally.
    const profileDrive = {
      id: 'dormant-profile-rule',
      userId,
      sessionId: 'dormant-profile',
      adapterId: 'gdrive',
      selectorType: 'hierarchy',
      selector: driveRule(DOC, 'file').selector,
      actions: ['read' as const],
      displayLabel: 'Dormant Doc',
      addedVia: 'initial_bind' as const,
      createdAt: now,
    };
    app.db
      .insert(schema.workSessions)
      .values({
        id: 'dormant-profile',
        userId,
        label: 'profile',
        bindingKind: 'profile_url',
        externalKey: 'dormant-profile',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    app.db.insert(sessionScopeRules).values(profileDrive).run();
    const edit = await app.fetch(
      '/api/sessions/dormant-profile/rules',
      human(admin, {
        body: { rules: [notionRule(NOTION_ROOT), driveRule(DOC, 'file', 'Dormant Doc')] },
      }),
    );
    expect(edit.status).toBe(200);
    expect(rulesOf(app, userId, 'gdrive')).toEqual([profileDrive]);
    const revoke = await app.fetch(
      '/api/sessions/dormant-profile/rules/dormant-profile-rule/revoke',
      human(admin),
    );
    expect(revoke.status).toBe(200);
    const revokedAudit = app.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tool, 'scope_revoke'))
      .all()
      .at(-1);
    expect(revokedAudit?.targetId).toMatch(/^gdrive:sha256:[0-9a-f]{16}$/);

    // The other user's Drive grants and every credential stay untouched.
    expect(rulesOf(app, state.other.id, 'gdrive')).toHaveLength(1);
    const driveCredentials = (rows: typeof initial.credentials) =>
      rows.filter(({ adapterId }) => adapterId === 'gdrive');
    expect(driveCredentials(app.db.select().from(upstreamCredentials).all())).toEqual(
      driveCredentials(initial.credentials),
    );
    expect(dispatcher.googleAttempts()).toBe(0);
    expect(google.counts).toEqual(googleCounts);
    expect(dispatcher.attempts.some(({ service }) => service === 'notion')).toBe(true);
    app.db.$client.close();
  });
});

describe('Google Drive configured (D7)', () => {
  let app: App;
  let dispatcher: ReturnType<typeof upstreamDispatcher>;
  let state: Awaited<ReturnType<typeof populate>>;

  beforeEach(async () => {
    ({ app, dispatcher } = start(true, 'scopemcp-quota-1'));
    state = await populate(app);
  });

  afterEach(() => {
    app.db.$client.close();
  });

  const stored = (userId = state.userId) => app.upstream.vault.loadCredentials(userId, 'gdrive');
  const pending = (userId: string, adapterId: string) =>
    approvalsOf(app, userId).filter(
      (row) => row.adapterId === adapterId && row.status === 'PENDING',
    );

  it('connects, reads and searches through the real adapter, refreshes and sends the quota header only to MCP', async () => {
    expect(stored()?.credentials.accountKeyHash).toBe(sha256(SUBJECT));
    const status = await (
      await app.fetch('/api/status', human(state.admin, { method: 'GET' }))
    ).json();
    expect(status).toMatchObject({
      adapters: [{ id: 'notion' }, { id: 'gdrive', configured: true, status: 'active' }],
    });
    const list = (await (await mcp(app.fetch, state.token, TOOLS_LIST)).json()) as {
      result: { tools: { name: string; annotations: unknown }[] };
    };
    expect(list.result.tools.map(({ name }) => name)).toContain('gdrive_read');

    const read = await call(app, state.token, 'gdrive_read', { id: DOC });
    expect(read.result.isError).toBe(false);
    expect(read.text).toContain('Drive body text');
    expect(read.text).not.toContain('SECRET COMMENT THREAD');
    // The Notion link is granted in this mixed session and survives masking (D9).
    expect(read.text).toContain(NOTION_ROOT.replaceAll('-', ''));
    expect(
      google.toolCalls.filter(({ name }) => name === 'read_file_content').map(({ args }) => args),
    ).toEqual([{ fileId: DOC, includeComments: false }]);
    const search = await call(app, state.token, 'gdrive_search', { query: 'Quarterly' });
    expect(search.result.isError).toBe(false);
    expect(search.text).toContain(DOC);

    const mcpHeaders = google.mcpRequests.map(({ headers }) => headers.get('x-goog-user-project'));
    expect(mcpHeaders.length).toBeGreaterThan(0);
    expect(mcpHeaders.every((value) => value === 'scopemcp-quota-1')).toBe(true);
    expect(google.tokenRequests.every(({ headers }) => !headers.has('x-goog-user-project'))).toBe(
      true,
    );

    google.expireAccessTokens();
    const refreshed = await call(app, state.token, 'gdrive_read', { id: DOC });
    expect(refreshed.result.isError).toBe(false);
    expect(google.counts.refresh).toBe(1);
  });

  it('keeps rules and pending approvals on a same-account reconnect', async () => {
    const rules = rulesOf(app, state.userId);
    const approvals = approvalsOf(app, state.userId);
    expect(await connectDrive(app.fetch, state.admin, google, SUBJECT)).toBe(
      '/ui/?connected=gdrive',
    );
    expect(rulesOf(app, state.userId)).toEqual(rules);
    expect(approvalsOf(app, state.userId)).toEqual(approvals);
    expect((await call(app, state.token, 'gdrive_read', { id: DOC })).result.isError).toBe(false);
  });

  it('atomically invalidates only this user’s Drive grants on a different-account reconnect', async () => {
    const notionRules = rulesOf(app, state.userId, 'notion');
    const closed = approvalsOf(app, state.userId).filter(({ status }) => status !== 'PENDING');
    const otherRules = rulesOf(app, state.other.id);
    const otherApprovals = approvalsOf(app, state.other.id);
    expect(pending(state.userId, 'gdrive')).toHaveLength(1);

    expect(await connectDrive(app.fetch, state.admin, google, 'google-subject-switched')).toBe(
      '/ui/?connected=gdrive',
    );
    expect(stored()?.credentials.accountKeyHash).toBe(sha256('google-subject-switched'));
    expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
    expect(pending(state.userId, 'gdrive')).toEqual([]);
    expect(
      approvalsOf(app, state.userId).find(({ id }) => id === state.pendingDriveId),
    ).toMatchObject({ status: 'EXPIRED', decidedAt: now });
    expect(rulesOf(app, state.userId, 'notion')).toEqual(notionRules);
    expect(pending(state.userId, 'notion')).toHaveLength(1);
    for (const row of closed) {
      expect(approvalsOf(app, state.userId).find(({ id }) => id === row.id)).toEqual(row);
    }
    expect(rulesOf(app, state.other.id)).toEqual(otherRules);
    expect(approvalsOf(app, state.other.id)).toEqual(otherApprovals);
    expect((await call(app, state.token, 'gdrive_read', { id: DOC })).result.isError).toBe(true);
  });

  it('treats a stored credential without a fingerprint as a different account', async () => {
    const current = stored();
    if (!current) throw new Error('Missing Drive credential');
    const { accountKeyHash: _omit, ...credentials } = current.credentials;
    app.upstream.vault.saveCredentials(state.userId, 'gdrive', credentials, now);
    // Without a verified fingerprint the credential is not usable and nothing is advertised.
    const status = (await (
      await app.fetch('/api/status', human(state.admin, { method: 'GET' }))
    ).json()) as { adapters: { id: string; status: string }[] };
    expect(status.adapters.find(({ id }) => id === 'gdrive')?.status).toBe('reauth_required');
    const toolCalls = google.counts.toolCalls;
    expect((await call(app, state.token, 'gdrive_read', { id: DOC })).result.isError).toBe(true);
    expect(google.counts.toolCalls).toBe(toolCalls);

    expect(await connectDrive(app.fetch, state.admin, google, SUBJECT)).toBe(
      '/ui/?connected=gdrive',
    );
    expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
    expect(pending(state.userId, 'gdrive')).toEqual([]);
    expect(rulesOf(app, state.other.id, 'gdrive')).toHaveLength(1);
  });

  it('atomically invalidates Drive grants on disconnect, even when upstream revocation fails', async () => {
    google.revocationStatus = () => 503;
    const notionRules = rulesOf(app, state.userId, 'notion');
    const otherRules = rulesOf(app, state.other.id);
    const response = await app.fetch('/api/adapters/gdrive/disconnect', human(state.admin));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, upstreamRevoked: false });
    expect(google.counts.revoke).toBeGreaterThan(0);
    expect(stored()).toBeNull();
    expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
    expect(pending(state.userId, 'gdrive')).toEqual([]);
    expect(rulesOf(app, state.userId, 'notion')).toEqual(notionRules);
    expect(pending(state.userId, 'notion')).toHaveLength(1);
    expect(rulesOf(app, state.other.id)).toEqual(otherRules);
    expect(pending(state.other.id, 'gdrive')).toHaveLength(1);
  });

  it('does not revoke upstream or contact Google when disconnecting an inactive credential', async () => {
    app.upstream.vault.markReauthRequired(state.userId, 'gdrive', now);
    const attempts = dispatcher.googleAttempts();
    const response = await app.fetch('/api/adapters/gdrive/disconnect', human(state.admin));
    expect(await response.json()).toEqual({ ok: true, upstreamRevoked: false });
    expect(dispatcher.googleAttempts()).toBe(attempts);
    expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
  });

  it('rolls back the credential change when grant invalidation fails', async () => {
    const credential = app.db.select().from(upstreamCredentials).all();
    const rules = rulesOf(app, state.userId);
    const approvals = approvalsOf(app, state.userId);
    app.db.$client.exec(
      `CREATE TEMP TRIGGER block_invalidation BEFORE DELETE ON session_scope_rules
       WHEN OLD.adapter_id = 'gdrive' BEGIN SELECT RAISE(ABORT, 'blocked'); END;`,
    );
    expect(await connectDrive(app.fetch, state.admin, google, 'google-subject-switched')).toBe(
      '/ui/?connect_error=gdrive',
    );
    expect(stored()?.credentials.accountKeyHash).toBe(sha256(SUBJECT));
    expect((await app.fetch('/api/adapters/gdrive/disconnect', human(state.admin))).status).toBe(
      500,
    );
    expect(app.db.select().from(upstreamCredentials).all()).toEqual(credential);
    expect(rulesOf(app, state.userId)).toEqual(rules);
    expect(approvalsOf(app, state.userId)).toEqual(approvals);
    app.db.$client.exec('DROP TRIGGER block_invalidation');
  });

  it('reports inactive Drive credentials as unavailable without Google traffic', async () => {
    app.upstream.vault.markReauthRequired(state.userId, 'gdrive', now);
    const attempts = dispatcher.googleAttempts();
    const list = (await (await mcp(app.fetch, state.token, TOOLS_LIST)).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map(({ name }) => name)).not.toContain('gdrive_read');
    const scopeStatus = await call(app, state.token, 'scope_status');
    expect(scopeStatus.text).not.toContain(FOLDER);
    expect(
      (await call(app, state.token, 'gdrive_read', { id: DOC })).result.structuredContent,
    ).toMatchObject({ error: 'SCOPE_NOT_CONFIGURED' });
    const notionRead = await call(app, state.token, 'notion_fetch', { id: NOTION_ROOT });
    expect(notionRead.text).not.toContain(DOC);
    const browse = await app.fetch(
      '/api/sessions/browse',
      human(state.admin, { body: { adapterId: 'gdrive', url: FOLDER } }),
    );
    expect(browse.status).toBe(404);
    const add = await bind(app, state.token, state.admin, [driveRule(LOOSE, 'file')]);
    expect(add.status).toBe(409);
    expect(dispatcher.googleAttempts()).toBe(attempts);
  });

  describe('in-flight account switch', () => {
    async function switchDuring(
      matches: (call: { name: string; args: Record<string, unknown> }, phase: string) => boolean,
      name: string,
      args: Record<string, unknown>,
    ) {
      const held = barrier();
      const reached = barrier();
      dispatcher.gate = async (driveCall, phase) => {
        if (!matches(driveCall, phase)) return;
        dispatcher.gate = null;
        reached.release();
        await held.promise;
      };
      const result = call(app, state.token, name, args);
      await reached.promise;
      const mark = google.toolCalls.length;
      expect(await connectDrive(app.fetch, state.admin, google, 'google-subject-switched')).toBe(
        '/ui/?connected=gdrive',
      );
      const newToken = stored()?.credentials.accessToken;
      held.release();
      const outcome = await result;
      return { outcome, newToken, later: google.toolCalls.slice(mark) };
    }

    const lastAudit = (tool: string) =>
      app.db.select().from(auditLogs).where(eq(auditLogs.tool, tool)).all().at(-1);

    it('fails closed when the account changes while metadata verification is in flight', async () => {
      const { outcome, newToken, later } = await switchDuring(
        ({ name, args }, phase) =>
          phase === 'after' && name === 'get_file_metadata' && args.fileId === DOC,
        'gdrive_read',
        { id: DOC },
      );
      expect(outcome.result).toEqual(opaque);
      expect(later.every(({ token }) => token !== newToken)).toBe(true);
      expect(later.some(({ name }) => name === 'read_file_content')).toBe(false);
      expect(lastAudit('gdrive_read')).toMatchObject({
        decision: 'DENY',
        reasonCode: expect.stringMatching(/ACCOUNT_CHANGED|UPSTREAM_ERROR/),
      });
    });

    it('fails closed when the account changes between metadata and content retrieval', async () => {
      const { outcome, newToken, later } = await switchDuring(
        ({ name }, phase) => phase === 'before' && name === 'read_file_content',
        'gdrive_read',
        { id: DOC },
      );
      expect(outcome.result).toEqual(opaque);
      expect(outcome.text).not.toContain('Drive body text');
      expect(later.every(({ token }) => token !== newToken)).toBe(true);
      expect(lastAudit('gdrive_read')?.decision).toBe('DENY');
      expect(
        app.db
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.tool, 'gdrive_read'), eq(auditLogs.decision, 'ALLOW')))
          .all(),
      ).toEqual([]);
    });

    it('fails closed when a search source fails after the switch', async () => {
      const ticket = await bindTicket(app.fetch, state.token, CONVERSATION);
      expect(
        (
          await app.fetch(
            '/api/bind',
            human(state.admin, {
              body: {
                ticket,
                rules: [driveRule(FOLDER, 'folder'), driveRule(FOLDER_2, 'folder')],
              },
            }),
          )
        ).status,
      ).toBe(200);
      const { outcome, newToken, later } = await switchDuring(
        ({ name, args }, phase) =>
          phase === 'after' && name === 'search_files' && String(args.query).includes(FOLDER_2),
        'gdrive_search',
        { query: 'Drive' },
      );
      expect(outcome.result).toEqual(opaque);
      expect(later.every(({ token }) => token !== newToken)).toBe(true);
    });

    it('fails closed when the account changes during a token refresh', async () => {
      google.expireAccessTokens();
      const gate = google.gate();
      google.refreshGate = gate;
      const result = call(app, state.token, 'gdrive_read', { id: DOC });
      await vi.waitFor(() => expect(google.counts.refresh).toBe(1));
      google.refreshGate = null;
      expect(await connectDrive(app.fetch, state.admin, google, 'google-subject-switched')).toBe(
        '/ui/?connected=gdrive',
      );
      const newToken = stored()?.credentials.accessToken;
      const mark = google.toolCalls.length;
      gate.release();
      expect((await result).result).toEqual(opaque);
      expect(google.toolCalls.slice(mark).every(({ token }) => token !== newToken)).toBe(true);
      expect(stored()?.credentials.accountKeyHash).toBe(sha256('google-subject-switched'));
    });
  });

  describe('grant and account consistency', () => {
    it('reads session grants and pins the account from one database snapshot', async () => {
      // A second server process sharing the SQLite file commits a different-account callback
      // right after this process looked up the session's Drive grants.
      const second = start(true);
      const lookup = SessionResolver.prototype.lookup;
      const spy = vi.spyOn(SessionResolver.prototype, 'lookup').mockImplementationOnce(function (
        this: SessionResolver,
        ...args
      ) {
        const session = lookup.apply(this, args);
        const tokens = google.issueTokens('google-subject-switched');
        const current = second.app.upstream.vault.loadCredentials(state.userId, 'gdrive');
        if (!current) throw new Error('Missing Drive credential');
        second.app.db.transaction((tx) => {
          invalidateAdapterGrants(tx, state.userId, 'gdrive', now);
          second.app.upstream.vault.saveCredentials(
            state.userId,
            'gdrive',
            {
              ...current.credentials,
              ...tokens,
              accountKeyHash: accountKeyHash('google-subject-switched'),
            },
            now,
          );
        });
        return session;
      });
      const mark = google.toolCalls.length;
      const outcome = await call(app, state.token, 'gdrive_read', { id: DOC });
      spy.mockRestore();
      second.app.db.$client.close();
      expect(outcome.result.isError).toBe(true);
      expect(outcome.text).not.toContain('Drive body text');
      expect(google.toolCalls.slice(mark)).toEqual([]);
    });

    it('reads delivery-time masking grants and adapter availability from one database snapshot', async () => {
      // The Drive grant is dormant: the stored credential has no verified fingerprint.
      const current = stored();
      if (!current) throw new Error('Missing Drive credential');
      const { accountKeyHash: _omit, ...credentials } = current.credentials;
      app.upstream.vault.saveCredentials(state.userId, 'gdrive', credentials, now);
      // A second server process sharing the SQLite file commits a different-account callback
      // right after delivery read the session's grants, removing the dormant Drive grant and
      // activating the new account.
      const second = start(true);
      const lookupById = SessionResolver.prototype.lookupById;
      let reads = 0;
      const spy = vi.spyOn(SessionResolver.prototype, 'lookupById').mockImplementation(function (
        this: SessionResolver,
        ...args
      ) {
        const session = lookupById.apply(this, args);
        if (++reads !== 2) return session;
        const tokens = google.issueTokens('google-subject-switched');
        second.app.db.transaction((tx) => {
          invalidateAdapterGrants(tx, state.userId, 'gdrive', now);
          second.app.upstream.vault.saveCredentials(
            state.userId,
            'gdrive',
            {
              ...credentials,
              ...tokens,
              accountKeyHash: accountKeyHash('google-subject-switched'),
            },
            now,
          );
        });
        return session;
      });
      const outcome = await call(app, state.token, 'notion_fetch', { id: NOTION_ROOT });
      spy.mockRestore();
      second.app.db.$client.close();
      expect(reads).toBe(2);
      expect(stored()?.credentials.accountKeyHash).toBe(sha256('google-subject-switched'));
      expect(rulesOf(app, state.userId).map(({ adapterId }) => adapterId)).toEqual(['notion']);
      expect(outcome.result.isError).toBe(false);
      expect(outcome.text).toContain('Linked Drive doc');
      expect(outcome.text).not.toContain(FOLDER);
    });

    it('reads scope_status grants and adapter availability from one database snapshot', async () => {
      const current = stored();
      if (!current) throw new Error('Missing Drive credential');
      const { accountKeyHash: _omit, ...credentials } = current.credentials;
      app.upstream.vault.saveCredentials(state.userId, 'gdrive', credentials, now);
      // The second process switches accounts right after the session was resolved.
      const second = start(true);
      const lookup = SessionResolver.prototype.lookup;
      const spy = vi.spyOn(SessionResolver.prototype, 'lookup').mockImplementationOnce(function (
        this: SessionResolver,
        ...args
      ) {
        const session = lookup.apply(this, args);
        const tokens = google.issueTokens('google-subject-switched');
        second.app.db.transaction((tx) => {
          invalidateAdapterGrants(tx, state.userId, 'gdrive', now);
          second.app.upstream.vault.saveCredentials(
            state.userId,
            'gdrive',
            {
              ...credentials,
              ...tokens,
              accountKeyHash: accountKeyHash('google-subject-switched'),
            },
            now,
          );
        });
        return session;
      });
      const outcome = await call(app, state.token, 'scope_status');
      spy.mockRestore();
      second.app.db.$client.close();
      expect(rulesOf(app, state.userId).map(({ adapterId }) => adapterId)).toEqual(['notion']);
      const status = outcome.result.structuredContent as {
        session: { rules: { adapterId: string }[] };
      };
      expect(status.session.rules.map(({ adapterId }) => adapterId)).toEqual(['notion']);
      expect(outcome.text).not.toContain(FOLDER);
      expect(outcome.text).not.toContain(DRIVE_LABEL);
    });

    it('fails closed when the account switches away and back during a call', async () => {
      const held = barrier();
      const reached = barrier();
      dispatcher.gate = async ({ name, args }, phase) => {
        if (phase !== 'after' || name !== 'get_file_metadata' || args.fileId !== DOC) return;
        dispatcher.gate = null;
        reached.release();
        await held.promise;
      };
      const result = call(app, state.token, 'gdrive_read', { id: DOC });
      await reached.promise;
      expect(await connectDrive(app.fetch, state.admin, google, 'google-subject-switched')).toBe(
        '/ui/?connected=gdrive',
      );
      expect(await connectDrive(app.fetch, state.admin, google, SUBJECT)).toBe(
        '/ui/?connected=gdrive',
      );
      expect(stored()?.credentials.accountKeyHash).toBe(sha256(SUBJECT));
      expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
      const mark = google.toolCalls.length;
      held.release();
      const outcome = await result;
      expect(outcome.result).toEqual(opaque);
      expect(google.toolCalls.slice(mark)).toEqual([]);
    });

    it('keeps the disconnect local for an active credential without a verified fingerprint', async () => {
      const current = stored();
      if (!current?.credentials.revocationEndpoint) throw new Error('Missing Drive credential');
      const { accountKeyHash: _omit, ...credentials } = current.credentials;
      app.upstream.vault.saveCredentials(state.userId, 'gdrive', credentials, now);
      const attempts = dispatcher.googleAttempts();
      const revocations = google.counts.revoke;
      const response = await app.fetch('/api/adapters/gdrive/disconnect', human(state.admin));
      expect([response.status, await response.json()]).toEqual([
        200,
        { ok: true, upstreamRevoked: false },
      ]);
      expect(dispatcher.googleAttempts()).toBe(attempts);
      expect(google.counts.revoke).toBe(revocations);
      expect(stored()).toBeNull();
      expect(rulesOf(app, state.userId, 'gdrive')).toEqual([]);
    });
  });
});
