// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../web/src/App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom replaces the global URL, so resolve the path without it.
const webDist = join(import.meta.dirname, '../../web/dist');
const CSRF = 'csrf-token-canary';
const TICKET = 'ticket-canary-1';
const PUBLIC_BASE_URL = 'https://scopemcp.example.com';
const DRIVE_WARNING =
  'Turn off the built-in Google Drive connector in Claude and ChatGPT settings. Built-in connectors bypass ScopeMCP scopes.';
const NOTION_WARNING =
  'Turn off the built-in Notion connector in Claude and ChatGPT settings. Built-in connectors bypass ScopeMCP scopes.';
const SLUG_TAKEN =
  'This slug is already in use. If the profile was revoked, reactivate it with Edit scope in the list below.';
const INVALID_SLUG =
  'A slug can contain only lowercase letters, digits, and hyphens, and must start and end with a lowercase letter or digit.';

const RESOURCE_UNVERIFIED =
  'The target item could not be verified in Google Drive, so the request was not approved. It may be in the trash, a shortcut, or inaccessible. The request is still pending.';

// Notion IDs are UUIDs. Drive IDs are case-sensitive, and one is identical to a Notion ID.
const NOTION_ROOT = '11111111-1111-4111-8111-111111111111';
const NOTION_CHILD = '22222222-2222-4222-8222-222222222222';
const NOTION_GRANDCHILD = '33333333-3333-4333-8333-333333333333';
const SHARED_ID = NOTION_CHILD;
const MY_DRIVE = '0AbCdMyDriveRootFolder9';
const DRIVE_FOLDER = '1FoLdErPrOjEcTsAbCdEfGhIjK';
const DRIVE_SUBFOLDER = '1SuBfOlDeRaBcDeFgHiJkLmNoP';
const CASE_A = '1CaSeSeNsItIvEaBcDeFgH';
const CASE_B = '1cAsEsEnSiTiVeAbCdEfGh';
const DORMANT_FILE = '1DoRmAnTfIlEaBcDeFgHiJkLm';
const DORMANT_FOLDER = '1DoRmAnTfOlDeRaBcDeFgHiJk';

type Adapter = { id: string; displayName: string; configured: boolean; status: string };
const notion = (status = 'active'): Adapter => ({
  id: 'notion',
  displayName: 'Notion',
  configured: true,
  status,
});
const gdrive = (status = 'active'): Adapter => ({
  id: 'gdrive',
  displayName: 'Google Drive',
  configured: status !== 'not_configured',
  status,
});
const gatewayStatus = (adapters: Adapter[]) => ({
  publicBaseUrl: PUBLIC_BASE_URL,
  mcpUrl: `${PUBLIC_BASE_URL}/mcp`,
  adapters,
});
const node = (resourceId: string, resourceType: string, title: string, hasChildren = false) => ({
  resourceId,
  resourceType,
  title,
  hasChildren,
});
const rule = (
  adapterId: string,
  resourceId: string,
  resourceType: string,
  includeDescendants: boolean,
  displayLabel: string,
) => ({ adapterId, selector: { resourceId, resourceType, includeDescendants }, displayLabel });

// --- HTTP boundary ---------------------------------------------------------------------------

type Call = { method: string; path: string; csrf: string | null; body: unknown };
type Reply = { status?: number; body: unknown };
type Route = Reply | ((call: Call) => Reply | Promise<Reply>);

let routes: Map<string, Route>;
let calls: Call[];
let unexpected: string[];

function serve(entries: Record<string, Route>) {
  for (const [key, route] of Object.entries(entries)) routes.set(key, route);
}

const callsTo = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path);

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? 'GET';
  const path = String(input);
  const headers = new Headers(init?.headers);
  const call: Call = {
    method,
    path,
    csrf: headers.get('X-CSRF-Token'),
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  };
  calls.push(call);
  const route = routes.get(`${method} ${path}`);
  if (!route) {
    unexpected.push(`${method} ${path}`);
    return Response.json({ error: 'unexpected' }, { status: 599 });
  }
  const reply = typeof route === 'function' ? await route(call) : route;
  return Response.json(reply.body, { status: reply.status ?? 200 });
}

// --- DOM helpers -----------------------------------------------------------------------------

let container: HTMLDivElement;
let root: Root | undefined;

async function settle() {
  // Lets every resolved fetch and React update run, without fixed delays.
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(url: string) {
  window.history.replaceState(null, '', url);
  root = createRoot(container);
  await act(async () => root?.render(createElement(App)));
  await settle();
}

async function unmount() {
  await act(async () => root?.unmount());
  root = undefined;
}

function find<T extends Element>(scope: ParentNode, selector: string, text?: string): T {
  const matches = [...scope.querySelectorAll<T>(selector)].filter(
    (element) => text === undefined || (element.textContent ?? '').includes(text),
  );
  if (matches.length === 0) throw new Error(`No ${selector} containing ${text ?? '(any)'}`);
  return matches[0] as T;
}

function findAll<T extends Element>(scope: ParentNode, selector: string, text?: string): T[] {
  return [...scope.querySelectorAll<T>(selector)].filter(
    (element) => text === undefined || (element.textContent ?? '').includes(text),
  );
}

function button(scope: ParentNode, text: string) {
  const match = findAll<HTMLButtonElement>(scope, 'button').filter(
    (element) => element.textContent?.trim() === text,
  );
  if (match.length !== 1) throw new Error(`Expected one button ${text}, found ${match.length}`);
  return match[0] as HTMLButtonElement;
}

async function click(element: Element) {
  await act(async () => (element as HTMLElement).click());
  await settle();
}

async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

/** Submits the scope browse form of a picker with the given address. */
async function browseFor(scope: ParentNode, address: string) {
  const input = find<HTMLInputElement>(scope, 'input[name="url"]');
  input.value = address;
  await click(find(scope, 'form button[type="submit"]'));
}

function section(heading: string) {
  const match = findAll<HTMLElement>(container, 'section').filter(
    (element) => element.querySelector('h2')?.textContent === heading,
  );
  if (match.length !== 1) throw new Error(`Expected one section ${heading}`);
  return match[0] as HTMLElement;
}

/** The tree fieldset or the selected-rules fieldset of a picker. */
const fieldset = (scope: ParentNode, legend: string) => {
  const match = findAll<HTMLFieldSetElement>(scope, 'fieldset').filter((element) =>
    element.querySelector('legend')?.textContent?.startsWith(legend),
  );
  if (match.length !== 1) throw new Error(`Expected one fieldset ${legend}`);
  return match[0] as HTMLFieldSetElement;
};
const selected = (scope: ParentNode) => fieldset(scope, 'Selected scopes');
const selectedItems = (scope: ParentNode) => findAll<HTMLLIElement>(selected(scope), 'li');

/** Ticks the selection checkbox of the tree node with this title. */
async function pick(scope: ParentNode, legend: string, title: string, descendants?: string) {
  const item = find<HTMLLIElement>(fieldset(scope, legend), 'li', title);
  await click(find(item, 'input[type="checkbox"]'));
  if (descendants) {
    const fresh = find<HTMLLIElement>(fieldset(scope, legend), 'li', title);
    await click(find(find(fresh, 'label', descendants), 'input'));
  }
}

function serviceSelect(scope: ParentNode) {
  return find<HTMLSelectElement>(scope, 'select');
}

beforeEach(() => {
  routes = new Map();
  calls = [];
  unexpected = [];
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  serve({
    'GET /api/session': {
      body: { user: { id: 'u1', label: 'Signed in with Notion' }, csrfToken: CSRF },
    },
  });
});

afterEach(async () => {
  await unmount();
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  expect(unexpected).toEqual([]);
  for (const call of calls.filter(({ method }) => method === 'POST')) {
    const beginsNotionAuth = ['/api/sign-in', '/api/setup'].includes(call.path);
    expect(call.csrf, call.path).toBe(beginsNotionAuth ? null : CSRF);
  }
});

// --- Built bundle ----------------------------------------------------------------------------

describe('built bundle', () => {
  let bundle: string;
  beforeAll(() => {
    if (!existsSync(join(webDist, 'index.html'))) {
      throw new Error('Build the web UI first: pnpm --filter @scopemcp/web run build');
    }
    const assets = join(webDist, 'assets');
    bundle = readdirSync(assets)
      .filter((file) => file.endsWith('.js'))
      .map((file) => readFileSync(join(assets, file), 'utf8'))
      .join('\n')
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  });

  it.each([
    'scopemcp.onboarding.v3',
    DRIVE_WARNING,
    NOTION_WARNING,
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    '/api/adapters/gdrive/callback',
    'Google Drive URL or ID',
    '/api/bind/browse',
    '/api/sessions/browse',
    RESOURCE_UNVERIFIED,
  ])('includes %s', (value) => {
    expect(bundle).toContain(value);
  });

  it.each([
    'scopemcp.onboarding.v2',
    'Notion pages to read in this conversation',
    'Connect Notion in the dashboard first.',
  ])('omits obsolete %s', (value) => {
    expect(bundle).not.toContain(value);
  });
});

describe('Notion sign-in pages', () => {
  const next = '/authorize?client_id=connector&state=one%20two';

  it('starts Notion sign-in with the original consent request', async () => {
    serve({
      'GET /api/setup': { body: { required: false, link: false } },
      'POST /api/sign-in': { status: 429, body: { error: 'rate_limited' } },
    });
    await mount(`/ui/login?next=${encodeURIComponent(next)}`);
    await click(button(container, 'Sign in with Notion'));
    expect(callsTo('POST', '/api/sign-in').map(({ body }) => body)).toEqual([{ next }]);
    expect(container.textContent).toContain('Too many sign-in attempts. Try again later.');
    expect(findAll(container, 'input')).toEqual([]);
  });

  it('shows the missing setup secret and hides the setup form', async () => {
    serve({
      'GET /api/setup': { body: { required: true, link: false, setupCodeConfigured: false } },
    });
    await mount('/ui/setup');
    expect(find(container, '[role=alert]').textContent).toContain('SETUP_CODE');
    expect(findAll(container, 'input[name=setupCode]')).toEqual([]);
  });

  it('submits the setup code and preserves the original consent request', async () => {
    serve({
      'GET /api/setup': { body: { required: true, link: true } },
      'POST /api/setup': { status: 403, body: { error: 'invalid_setup_code' } },
    });
    await mount(`/ui/setup?next=${encodeURIComponent(next)}`);
    expect(container.textContent).toContain('link your existing account and keep your data');
    const field = find<HTMLInputElement>(container, 'input[name="setupCode"]');
    expect(field.type).toBe('password');
    await type(field, 'test-setup-code-41b8fa');
    await click(button(container, 'Continue with Notion'));
    expect(callsTo('POST', '/api/setup').map(({ body }) => body)).toEqual([
      { setupCode: 'test-setup-code-41b8fa', next },
    ]);
    expect(container.textContent).toContain('The setup code is incorrect.');
  });
});

// --- Dashboard and onboarding ----------------------------------------------------------------

describe('DashboardPage', () => {
  function serveDashboard(adapters: Adapter[]) {
    serve({
      'GET /healthz': { body: { ok: true } },
      'GET /api/status': { body: gatewayStatus(adapters) },
      'GET /api/onboarding': {
        body: {
          mcpUrl: `${PUBLIC_BASE_URL}/mcp`,
          profileUrl: null,
          steps: { signIn: true, connectClient: false, tryIt: false },
        },
      },
    });
  }
  const driveItem = () => find<HTMLLIElement>(container, 'li', 'Google Drive ·');
  const notionItem = () => find<HTMLLIElement>(container, 'li', 'Notion ·');

  it('disables Drive connect with env-var setup guidance when Google is not configured', async () => {
    serveDashboard([notion(), gdrive('not_configured')]);
    await mount('/ui/');
    const item = driveItem();
    expect(item.textContent).toContain('Google Drive · Server setup required');
    expect(item.textContent).toContain('GOOGLE_CLIENT_ID');
    expect(item.textContent).toContain('GOOGLE_CLIENT_SECRET');
    expect(find(item, 'code', 'callback').textContent).toBe(
      `${PUBLIC_BASE_URL}/api/adapters/gdrive/callback`,
    );
    const connect = button(item, 'Connect');
    expect(connect.disabled).toBe(true);
    expect(findAll(item, 'button', 'Disconnect')).toEqual([]);
    await click(connect);
    expect(calls.filter(({ method }) => method === 'POST')).toEqual([]);
    // Notion is unaffected and keeps its own notice.
    expect(button(notionItem(), 'Reconnect').disabled).toBe(false);
    expect(notionItem().textContent).toContain('Notion Settings > Connections');
    expect(notionItem().textContent).toContain('Signing in with Notion again reconnects Notion.');
    expect(container.textContent).toContain('Signed in with Notion');
    expect(container.textContent).not.toContain('@');
    expect(item.textContent).not.toContain('Google Account');
  });

  it('shows the Google account notice when connected and refreshes status after disconnect', async () => {
    serveDashboard([notion(), gdrive('active')]);
    serve({
      'POST /api/adapters/gdrive/disconnect': () => {
        serveDashboard([notion(), gdrive('not_connected')]);
        return { body: { ok: true } };
      },
    });
    await mount('/ui/?connected=gdrive');
    expect(find(container, 'p[role="status"]').textContent).toBe('Connected.');
    let item = driveItem();
    expect(item.textContent).toContain('Google Drive · Connected');
    expect(item.textContent).toContain('with a different Google account');
    expect(item.textContent).toContain(
      'Reconnecting with the same Google account keeps its scopes',
    );
    expect(item.textContent).toContain('Google Account > Security > Third-party apps & services');
    expect(item.textContent).not.toContain('GOOGLE_CLIENT_ID');

    await click(button(item, 'Disconnect'));
    expect(callsTo('POST', '/api/adapters/gdrive/disconnect')).toHaveLength(1);
    expect(callsTo('GET', '/api/status')).toHaveLength(2);
    item = driveItem();
    expect(item.textContent).toContain('Google Drive · Not connected');
    expect(item.textContent).not.toContain('Google Account');
    expect(button(item, 'Connect').disabled).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('offers reconnect and disconnect when Drive needs reauthentication', async () => {
    serveDashboard([notion('not_connected'), gdrive('reauth_required')]);
    await mount('/ui/');
    const item = driveItem();
    expect(item.textContent).toContain('Google Drive · Reauthorization required');
    expect(button(item, 'Reconnect').disabled).toBe(false);
    expect(button(item, 'Disconnect').disabled).toBe(false);
    expect(item.textContent).toContain('Google Account');
    expect(findAll(notionItem(), 'button', 'Disconnect')).toEqual([]);
  });

  it('does not inherit a completed v2 checklist for the new Drive item', async () => {
    serveDashboard([notion(), gdrive()]);
    localStorage.setItem('scopemcp.onboarding.v2', '1111');
    await mount('/ui/');
    const list = find<HTMLElement>(container, 'section', 'Protection boundary checklist');
    const boxes = () => findAll<HTMLInputElement>(list, 'input[type="checkbox"]');
    const labels = findAll(list, 'label').map(({ textContent }) => textContent);
    expect(labels[0]).toBe(NOTION_WARNING);
    expect(labels[1]).toBe(DRIVE_WARNING);
    expect(labels).toHaveLength(5);
    expect(labels.join('\n')).toContain('unified search');
    expect(labels.join('\n')).toContain('cross-chat memory');
    expect(labels.join('\n')).toContain('Use only the ScopeMCP custom connector.');
    expect(list.textContent).toContain(
      'Content already shown in a conversation or memory cannot be recalled.',
    );
    expect(boxes().map(({ checked }) => checked)).toEqual([false, false, false, false, false]);

    await click(boxes()[1] as HTMLInputElement);
    expect(localStorage.getItem('scopemcp.onboarding.v3')).toBe('01000');
    expect(localStorage.getItem('scopemcp.onboarding.v2')).toBe('1111');
    await unmount();
    await mount('/ui/');
    const remounted = find<HTMLElement>(container, 'section', 'Protection boundary checklist');
    expect(
      findAll<HTMLInputElement>(remounted, 'input[type="checkbox"]').map(({ checked }) => checked),
    ).toEqual([false, true, false, false, false]);
  });
});

// --- Bind page -------------------------------------------------------------------------------

describe('BindPage', () => {
  function serveBind(adapters: Adapter[], existingRules: unknown[]) {
    serve({
      [`GET /api/bind?ticket=${TICKET}`]: {
        body: { expiresAt: 1, adapters, existingRules },
      },
    });
  }
  const browseReplies = new Map<string, unknown>();
  function serveBrowse() {
    serve({
      'POST /api/bind/browse': (call) => {
        const { adapterId, url } = call.body as { adapterId: string; url: string };
        const reply = browseReplies.get(`${adapterId} ${url}`);
        return reply ? { body: reply } : { status: 404, body: { error: 'not_found' } };
      },
    });
  }
  const browseCalls = () =>
    callsTo('POST', '/api/bind/browse').map(({ body }) => body as Record<string, unknown>);
  const saves = () => callsTo('POST', '/api/bind').map(({ body }) => body);

  beforeEach(() => {
    browseReplies.clear();
    serveBrowse();
  });

  it('binds a Drive-only account, resolving My Drive to the concrete folder ID', async () => {
    serveBind([notion('not_connected'), gdrive()], []);
    browseReplies.set(`gdrive https://drive.google.com/drive/my-drive`, {
      root: node(MY_DRIVE, 'folder', 'My Drive', true),
      children: [node(CASE_A, 'file', 'Case A doc')],
    });
    serve({ 'POST /api/bind': { body: { ok: true, ruleCount: 1 } } });
    await mount(`/ui/bind?ticket=${TICKET}`);
    expect(find(container, 'h1').textContent).toBe('Scope for this conversation');
    const select = serviceSelect(container);
    expect(select.value).toBe('gdrive');
    expect([...select.options].map(({ value }) => value)).toEqual(['gdrive']);
    expect(find(container, 'form label', 'Google Drive URL or ID')).toBeTruthy();

    await browseFor(container, 'https://drive.google.com/drive/my-drive');
    expect(browseCalls()).toEqual([
      { ticket: TICKET, adapterId: 'gdrive', url: 'https://drive.google.com/drive/my-drive' },
    ]);
    const tree = fieldset(container, 'Select files and folders to read');
    // A Drive file offers no descendant widening; a folder does.
    expect(findAll(find(tree, 'li', 'Case A doc'), 'label', 'Include contents')).toEqual([]);
    await pick(container, 'Select files and folders to read', 'My Drive', 'Include contents');
    await click(button(selected(container), 'Save scope'));
    expect(saves()).toEqual([
      { ticket: TICKET, rules: [rule('gdrive', MY_DRIVE, 'folder', true, 'My Drive')] },
    ]);
    expect(JSON.stringify(saves())).not.toContain('"root"');
    expect(find(container, 'p[role="status"]').textContent).toBe(
      'Scope saved. Return to your Claude or ChatGPT conversation.',
    );
  });

  it('preloads mixed rules, switches services, drills down per service and saves once', async () => {
    serveBind(
      [notion(), gdrive()],
      [
        rule('notion', NOTION_ROOT, 'page', true, 'Notion root'),
        rule('gdrive', DRIVE_FOLDER, 'folder', true, 'Projects'),
      ],
    );
    browseReplies.set(`notion https://www.notion.so/${NOTION_ROOT}`, {
      root: node(NOTION_ROOT, 'page', 'Notion root', true),
      children: [node(NOTION_CHILD, 'page', 'Notion child', true)],
    });
    browseReplies.set(`notion ${NOTION_CHILD}`, {
      root: node(NOTION_CHILD, 'page', 'Notion child', true),
      children: [node(NOTION_GRANDCHILD, 'page', 'Notion grandchild')],
    });
    browseReplies.set(`gdrive ${DRIVE_FOLDER}`, {
      root: node(DRIVE_FOLDER, 'folder', 'Projects', true),
      children: [
        node(DRIVE_SUBFOLDER, 'folder', 'Sub folder', true),
        node(CASE_A, 'file', 'Upper case doc'),
        node(CASE_B, 'file', 'Lower case doc'),
      ],
    });
    browseReplies.set(`gdrive ${DRIVE_SUBFOLDER}`, {
      root: node(DRIVE_SUBFOLDER, 'folder', 'Sub folder', true),
      children: [node(SHARED_ID, 'file', 'Same ID as Notion child')],
    });
    let failFirst = true;
    serve({
      'POST /api/bind': () => {
        if (failFirst) {
          failFirst = false;
          return { status: 400, body: { error: 'resource_unverified' } };
        }
        return { body: { ok: true, ruleCount: 6 } };
      },
    });
    await mount(`/ui/bind?ticket=${TICKET}`);
    expect(callsTo('GET', `/api/bind?ticket=${TICKET}`)).toHaveLength(1);
    expect(selectedItems(container).map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining(`Notion · Notion root · ${NOTION_ROOT}`),
      expect.stringContaining(`Google Drive · Projects · ${DRIVE_FOLDER}`),
    ]);
    const select = serviceSelect(container);
    expect([...select.options].map(({ value }) => value)).toEqual(['notion', 'gdrive']);
    expect(select.value).toBe('notion');

    // Notion: browse, drill down and back.
    await browseFor(container, `https://www.notion.so/${NOTION_ROOT}`);
    await click(button(fieldset(container, 'Select pages to read'), 'Show subpages'));
    await pick(container, 'Select pages to read', 'Notion grandchild');
    await click(button(fieldset(container, 'Select pages to read'), 'Back to parent page'));
    await pick(container, 'Select pages to read', 'Notion child', 'Include subpages');

    // Drive: switching keeps every selection but resets the browse input and tree.
    find<HTMLInputElement>(container, 'input[name="url"]').value = 'leftover';
    await choose(serviceSelect(container), 'gdrive');
    expect(find<HTMLInputElement>(container, 'input[name="url"]').value).toBe('');
    expect(findAll(container, 'legend', 'Select pages to read')).toEqual([]);
    expect(selectedItems(container)).toHaveLength(4);
    await browseFor(container, DRIVE_FOLDER);
    await pick(container, 'Select files and folders to read', 'Upper case doc');
    await pick(container, 'Select files and folders to read', 'Lower case doc');
    await click(button(fieldset(container, 'Select files and folders to read'), 'Show contents'));
    await pick(container, 'Select files and folders to read', 'Same ID as Notion child');
    await click(
      button(fieldset(container, 'Select files and folders to read'), 'Back to parent folder'),
    );
    expect(
      find(fieldset(container, 'Select files and folders to read'), 'li', 'Projects'),
    ).toBeTruthy();

    expect(browseCalls()).toEqual([
      { ticket: TICKET, adapterId: 'notion', url: `https://www.notion.so/${NOTION_ROOT}` },
      { ticket: TICKET, adapterId: 'notion', url: NOTION_CHILD },
      { ticket: TICKET, adapterId: 'gdrive', url: DRIVE_FOLDER },
      { ticket: TICKET, adapterId: 'gdrive', url: DRIVE_SUBFOLDER },
    ]);
    // The same ID in two services and two case-distinct Drive IDs are independent selections.
    const items = selectedItems(container);
    expect(items).toHaveLength(7);
    expect(findAll(selected(container), 'code', SHARED_ID)).toHaveLength(2);
    expect(findAll(selected(container), 'code', CASE_A)).toHaveLength(1);
    expect(findAll(selected(container), 'code', CASE_B)).toHaveLength(1);
    await click(button(find(selected(container), 'li', 'Notion grandchild'), 'Remove'));
    expect(findAll(selected(container), 'code', SHARED_ID)).toHaveLength(2);

    const expected = {
      ticket: TICKET,
      rules: [
        rule('notion', NOTION_ROOT, 'page', true, 'Notion root'),
        rule('gdrive', DRIVE_FOLDER, 'folder', true, 'Projects'),
        rule('notion', NOTION_CHILD, 'page', true, 'Notion child'),
        rule('gdrive', CASE_A, 'file', false, 'Upper case doc'),
        rule('gdrive', CASE_B, 'file', false, 'Lower case doc'),
        rule('gdrive', SHARED_ID, 'file', false, 'Same ID as Notion child'),
      ],
    };
    // A failed save keeps every selection; the retry sends the identical single payload.
    await click(button(selected(container), 'Save scope'));
    expect(find(container, 'p[role="alert"]').textContent).toContain(
      'Some Google Drive items cannot be verified',
    );
    expect(selectedItems(container)).toHaveLength(6);
    await click(button(selected(container), 'Save scope'));
    expect(saves()).toEqual([expected, expected]);
    expect(find(container, 'p[role="status"]').textContent).toContain('Scope saved.');
  });

  it.each(['not_configured', 'reauth_required'])(
    'retains or removes dormant Drive rules while editing Notion (%s)',
    async (driveStatus) => {
      serveBind(
        [notion(), gdrive(driveStatus)],
        [
          rule('gdrive', DORMANT_FILE, 'file', false, ''),
          rule('notion', NOTION_ROOT, 'page', false, 'Notion root'),
          rule('gdrive', DORMANT_FOLDER, 'folder', true, 'Dormant folder'),
        ],
      );
      browseReplies.set(`notion ${NOTION_CHILD}`, {
        root: node(NOTION_CHILD, 'page', 'Notion child'),
        children: [],
      });
      serve({ 'POST /api/bind': { body: { ok: true, ruleCount: 3 } } });
      await mount(`/ui/bind?ticket=${TICKET}`);
      // Drive cannot be browsed while dormant.
      expect([...serviceSelect(container).options].map(({ value }) => value)).toEqual(['notion']);
      const dormant = findAll(selected(container), 'li', 'Unavailable');
      expect(dormant).toHaveLength(2);
      for (const item of dormant) {
        expect(item.textContent).toContain(
          'This service cannot be used right now, so its scopes are paused.',
        );
        expect(findAll(item, 'input')).toEqual([]);
      }
      // An empty stored label renders a fallback but is saved unchanged.
      expect(find(selected(container), 'li', DORMANT_FILE).textContent).toContain(
        `Google Drive · ${DORMANT_FILE}`,
      );
      await click(button(find(selected(container), 'li', 'Dormant folder'), 'Remove'));
      await browseFor(container, NOTION_CHILD);
      await pick(container, 'Select pages to read', 'Notion child');
      const notionRoot = find(selected(container), 'li', 'Notion root');
      await click(find(find(notionRoot, 'label', 'Include subpages'), 'input'));
      await click(button(selected(container), 'Save scope'));
      expect(saves()).toEqual([
        {
          ticket: TICKET,
          rules: [
            rule('gdrive', DORMANT_FILE, 'file', false, ''),
            rule('notion', NOTION_ROOT, 'page', true, 'Notion root'),
            rule('notion', NOTION_CHILD, 'page', false, 'Notion child'),
          ],
        },
      ]);
      expect(browseCalls().map(({ adapterId }) => adapterId)).toEqual(['notion']);
    },
  );

  it('shows preloaded rules without any available service and links to the dashboard', async () => {
    serveBind(
      [notion('not_connected'), gdrive('not_configured')],
      [rule('gdrive', DORMANT_FILE, 'file', false, 'Dormant file')],
    );
    await mount(`/ui/bind?ticket=${TICKET}`);
    expect(
      find(container, 'a', 'Connect Notion or Google Drive in the dashboard first.'),
    ).toBeTruthy();
    expect(findAll(container, 'select')).toEqual([]);
    expect(selectedItems(container).map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining('Google Drive · Dormant file'),
    ]);
    await click(button(find(selected(container), 'li', 'Dormant file'), 'Remove'));
    // An empty replacement cannot be saved.
    expect(button(selected(container), 'Save scope').disabled).toBe(true);
    expect(selected(container).textContent).toContain('Revoke entire session');
  });

  it('reports an unusable ticket', async () => {
    serve({ [`GET /api/bind?ticket=${TICKET}`]: { status: 410, body: { error: 'ticket_used' } } });
    await mount(`/ui/bind?ticket=${TICKET}`);
    expect(find(container, 'p[role="alert"]').textContent).toBe(
      'This link cannot be used. Request a new setup link in Claude or ChatGPT.',
    );
    expect(findAll(container, 'fieldset')).toEqual([]);
  });
});

// --- Sessions page ---------------------------------------------------------------------------

describe('SessionsPage', () => {
  type StoredSession = {
    id: string;
    label: string;
    bindingKind: string;
    status: string;
    profileUrl?: string;
    clientBound?: boolean;
    rules: Record<string, unknown>[];
  };
  const stored = (id: string, base: ReturnType<typeof rule>) => ({
    id,
    ...base,
    selectorType: 'hierarchy',
    actions: ['read'],
    addedVia: 'initial_bind',
    createdAt: 1,
  });
  let sessions: StoredSession[];
  let adapters: Adapter[];

  beforeEach(() => {
    sessions = [];
    adapters = [notion(), gdrive()];
    serve({
      'GET /api/sessions': () => ({ body: { sessions } }),
      'GET /api/status': () => ({ body: gatewayStatus(adapters) }),
      'POST /api/sessions/browse': (call) => {
        const { adapterId, url } = call.body as { adapterId: string; url: string };
        if (adapterId === 'notion' && url === NOTION_ROOT) {
          return { body: { root: node(NOTION_ROOT, 'page', 'Notion root'), children: [] } };
        }
        if (adapterId === 'gdrive' && url === DRIVE_FOLDER) {
          return {
            body: {
              root: node(DRIVE_FOLDER, 'folder', 'Projects', true),
              children: [node(CASE_A, 'file', 'Upper case doc')],
            },
          };
        }
        return { status: 404, body: { error: 'not_found' } };
      },
    });
  });
  const browseCalls = () =>
    callsTo('POST', '/api/sessions/browse').map(({ body }) => body as Record<string, unknown>);

  async function pickMixed(scope: HTMLElement) {
    await browseFor(scope, NOTION_ROOT);
    await pick(scope, 'Select pages to read', 'Notion root', 'Include subpages');
    await choose(serviceSelect(scope), 'gdrive');
    await browseFor(scope, DRIVE_FOLDER);
    await pick(scope, 'Select files and folders to read', 'Projects', 'Include contents');
    await pick(scope, 'Select files and folders to read', 'Upper case doc');
  }
  const mixedRules = [
    rule('notion', NOTION_ROOT, 'page', true, 'Notion root'),
    rule('gdrive', DRIVE_FOLDER, 'folder', true, 'Projects'),
    rule('gdrive', CASE_A, 'file', false, 'Upper case doc'),
  ];

  it('creates a mixed Profile URL with slug validation and distinct 409 handling', async () => {
    const replies: Reply[] = [
      { status: 409, body: { error: 'slug_taken' } },
      { status: 409, body: { error: 'adapter_unavailable' } },
      {
        status: 201,
        body: {
          id: 'p1',
          label: 'Team',
          ruleCount: 3,
          slug: 'team-a',
          mcpUrl: `${PUBLIC_BASE_URL}/mcp/p/team-a`,
        },
      },
    ];
    serve({ 'POST /api/profiles': () => replies.shift() as Reply });
    await mount('/ui/sessions');
    const profile = section('Create Profile URL');
    const [slugInput, labelInput] = findAll<HTMLInputElement>(profile, 'label > input');
    if (!slugInput || !labelInput) throw new Error('Missing profile inputs');
    await pickMixed(profile);

    await type(slugInput, 'Bad Slug');
    await click(button(profile, 'Create Profile URL'));
    expect(find(container, 'p[role="alert"]').textContent).toBe(INVALID_SLUG);
    expect(callsTo('POST', '/api/profiles')).toEqual([]);

    await type(slugInput, 'team-a');
    await type(labelInput, '  Team  ');
    await click(button(profile, 'Create Profile URL'));
    expect(find(container, 'p[role="alert"]').textContent).toBe(SLUG_TAKEN);
    await click(button(profile, 'Create Profile URL'));
    const alert = find(container, 'p[role="alert"]').textContent;
    expect(alert).not.toBe(SLUG_TAKEN);
    expect(alert).toContain('A service connection changed');
    expect(selectedItems(profile)).toHaveLength(3);

    await click(button(profile, 'Create Profile URL'));
    const body = { slug: 'team-a', label: 'Team', rules: mixedRules };
    expect(callsTo('POST', '/api/profiles').map((call) => call.body)).toEqual([body, body, body]);
    expect(find(profile, 'code').textContent).toBe(`${PUBLIC_BASE_URL}/mcp/p/team-a`);
    expect(slugInput.value).toBe('');
    expect(labelInput.value).toBe('');
    // The picker starts over after a successful create.
    expect(findAll(profile, 'fieldset')).toEqual([]);
    expect(browseCalls().map(({ adapterId }) => adapterId)).toEqual(['notion', 'gdrive']);
  });

  it('creates a mixed signed session without a label or top-level adapterId', async () => {
    serve({
      'POST /api/signed-sessions': {
        status: 201,
        body: { id: 's1', label: 'Signed session', ruleCount: 3, sessionToken: 'scp_s1_token' },
      },
    });
    await mount('/ui/sessions');
    const signed = section('Create signed session');
    await pickMixed(signed);
    await click(button(signed, 'Create signed session'));
    expect(callsTo('POST', '/api/signed-sessions').map((call) => call.body)).toEqual([
      { rules: mixedRules },
    ]);
    expect(find(signed, 'code').textContent).toBe('scp_s1_token');
    // Selections made in one creation form never leak into the other.
    expect(findAll(section('Create Profile URL'), 'fieldset')).toEqual([]);
  });

  it.each(['not_configured', 'reauth_required'])(
    'edits fallback sessions with exact dormant Drive retention and isolated editors (%s)',
    async (driveStatus) => {
      adapters = [notion(), gdrive(driveStatus)];
      sessions = [
        {
          id: 'profile-1',
          label: 'Profile one',
          bindingKind: 'profile_url',
          status: 'revoked',
          profileUrl: `${PUBLIC_BASE_URL}/mcp/p/profile-one`,
          rules: [
            stored('r1', rule('gdrive', DORMANT_FILE, 'file', false, '')),
            stored('r2', rule('notion', NOTION_ROOT, 'page', true, 'Notion root')),
            stored('r3', rule('gdrive', DORMANT_FOLDER, 'folder', true, 'Dormant folder')),
          ],
        },
        {
          id: 'signed-1',
          label: 'Signed one',
          bindingKind: 'signed_token',
          status: 'active',
          clientBound: false,
          rules: [stored('r4', rule('gdrive', CASE_B, 'file', false, 'Signed dormant'))],
        },
        {
          id: 'claude-1',
          label: 'Claude conversation',
          bindingKind: 'anthropic_session',
          status: 'active',
          rules: [stored('r5', rule('notion', NOTION_CHILD, 'page', false, 'Claude page'))],
        },
      ];
      let failures = 1;
      serve({
        'POST /api/sessions/profile-1/rules': () => {
          if (failures-- > 0) return { status: 502, body: { error: 'upstream_unavailable' } };
          sessions = sessions.map((session) =>
            session.id === 'profile-1' ? { ...session, status: 'active' } : session,
          );
          return { body: { ok: true, ruleCount: 2 } };
        },
        'POST /api/sessions/signed-1/rules': { body: { ok: true, ruleCount: 1 } },
      });
      await mount('/ui/sessions');
      const card = () => section('Profile one');
      expect(card().textContent).toContain('This profile was revoked.');
      expect(findAll(card(), 'li', 'Unavailable')).toHaveLength(2);
      // Host conversations are edited through their bind link.
      expect(section('Claude conversation').textContent).toContain('scope_setup');
      expect(findAll(section('Claude conversation'), 'button', 'Edit scope')).toEqual([]);

      // Open, then close, the signed editor: nothing carries over to the profile editor.
      await click(button(section('Signed one'), 'Edit scope'));
      expect(selectedItems(section('Signed one'))).toHaveLength(1);
      await click(button(section('Signed one'), 'Close scope editor'));
      await click(button(card(), 'Edit scope'));
      expect(findAll(section('Signed one'), 'fieldset')).toEqual([]);
      const items = selectedItems(card());
      expect(items).toHaveLength(3);
      expect(items.map(({ textContent }) => textContent).join('\n')).not.toContain(
        'Signed dormant',
      );
      expect([...serviceSelect(card()).options].map(({ value }) => value)).toEqual(['notion']);

      await click(button(find(selected(card()), 'li', 'Dormant folder'), 'Remove'));
      await click(button(selected(card()), 'Save scope'));
      expect(find(container, 'p[role="alert"]').textContent).toBe(
        'Cannot reach Google Drive. Save again in a moment.',
      );
      expect(selectedItems(card())).toHaveLength(2);
      await click(button(selected(card()), 'Save scope'));
      const body = {
        rules: [
          rule('gdrive', DORMANT_FILE, 'file', false, ''),
          rule('notion', NOTION_ROOT, 'page', true, 'Notion root'),
        ],
      };
      expect(callsTo('POST', '/api/sessions/profile-1/rules').map((call) => call.body)).toEqual([
        body,
        body,
      ]);
      // The editor closes and both the sessions and the service status are reloaded.
      expect(findAll(card(), 'fieldset')).toEqual([]);
      expect(callsTo('GET', '/api/sessions')).toHaveLength(2);
      expect(callsTo('GET', '/api/status')).toHaveLength(2);
      expect(card().textContent).toContain('Active');

      // The signed editor sends only its own retained rule.
      await click(button(section('Signed one'), 'Edit scope'));
      await click(button(selected(section('Signed one')), 'Save scope'));
      expect(callsTo('POST', '/api/sessions/signed-1/rules').map((call) => call.body)).toEqual([
        { rules: [rule('gdrive', CASE_B, 'file', false, 'Signed dormant')] },
      ]);
      expect(browseCalls()).toEqual([]);
    },
  );

  /** A signed session whose client reset reloads the sessions and the service status. */
  function serveReset(onReset: () => void) {
    sessions.push({
      id: 'signed-reset',
      label: 'Reset trigger',
      bindingKind: 'signed_token',
      status: 'active',
      clientBound: true,
      rules: [stored('r8', rule('notion', NOTION_ROOT, 'page', false, 'Notion root'))],
    });
    serve({
      'POST /api/sessions/signed-reset/reset-client': () => {
        onReset();
        return { body: { ok: true } };
      },
    });
    return () => click(button(section('Reset trigger'), 'Reset client binding'));
  }

  it('drops a browse tree once its service is no longer the chosen one after a reload', async () => {
    serve({
      'POST /api/sessions/browse': (call) => {
        const { adapterId, url } = call.body as { adapterId: string; url: string };
        if (adapterId === 'notion' && url === NOTION_ROOT) {
          return {
            body: {
              root: node(NOTION_ROOT, 'page', 'Notion root'),
              children: [node(NOTION_CHILD, 'page', 'Notion child', true)],
            },
          };
        }
        return { status: 404, body: { error: 'not_found' } };
      },
    });
    let notionStatus = 'reauth_required';
    const reset = serveReset(() => {
      adapters = [notion(notionStatus), gdrive()];
    });
    await mount('/ui/sessions');
    const profile = section('Create Profile URL');
    await browseFor(profile, NOTION_ROOT);
    expect(button(fieldset(profile, 'Select pages to read'), 'Show subpages')).toBeTruthy();

    // Notion needs reauthorization, so the picker falls back to Google Drive.
    await reset();
    expect(serviceSelect(profile).value).toBe('gdrive');
    expect(findAll(profile, 'fieldset')).toEqual([]);
    for (const drillDown of findAll(profile, 'li button')) await click(drillDown);
    expect(browseCalls()).toEqual([{ adapterId: 'notion', url: NOTION_ROOT }]);

    // When Notion comes back, the dropped Notion tree does not reappear.
    notionStatus = 'active';
    await reset();
    expect(serviceSelect(profile).value).toBe('notion');
    expect(findAll(profile, 'fieldset')).toEqual([]);
    expect(browseCalls()).toEqual([{ adapterId: 'notion', url: NOTION_ROOT }]);
  });

  it('reloads an open editor when its stored rules change elsewhere', async () => {
    sessions = [
      {
        id: 'profile-2',
        label: 'Profile two',
        bindingKind: 'profile_url',
        status: 'active',
        profileUrl: `${PUBLIC_BASE_URL}/mcp/p/profile-two`,
        rules: [
          stored('r10', rule('notion', NOTION_ROOT, 'page', false, 'Notion root')),
          stored('r11', rule('gdrive', DRIVE_FOLDER, 'folder', true, 'Projects')),
        ],
      },
    ];
    const reset = serveReset(() => {
      // Another tab revokes the Drive rule.
      sessions = sessions.map((session) =>
        session.id === 'profile-2'
          ? { ...session, rules: session.rules.filter(({ id }) => id !== 'r11') }
          : session,
      );
    });
    serve({ 'POST /api/sessions/profile-2/rules': { body: { ok: true, ruleCount: 1 } } });
    await mount('/ui/sessions');
    const card = () => section('Profile two');
    await click(button(card(), 'Edit scope'));
    expect(selectedItems(card())).toHaveLength(2);

    await reset();
    const items = selectedItems(card());
    expect(items.map(({ textContent }) => textContent).join('\n')).not.toContain('Projects');
    const notionItem = find<HTMLLIElement>(selected(card()), 'li', 'Notion root');
    await click(find(find(notionItem, 'label', 'Include subpages'), 'input'));
    await click(button(selected(card()), 'Save scope'));
    expect(callsTo('POST', '/api/sessions/profile-2/rules').map((call) => call.body)).toEqual([
      { rules: [rule('notion', NOTION_ROOT, 'page', true, 'Notion root')] },
    ]);
  });

  it('keeps individual rule revocation for removing the last grant', async () => {
    sessions = [
      {
        id: 'signed-2',
        label: 'Signed two',
        bindingKind: 'signed_token',
        status: 'active',
        clientBound: true,
        rules: [stored('r9', rule('gdrive', CASE_A, 'file', false, 'Only rule'))],
      },
    ];
    serve({
      'POST /api/sessions/signed-2/rules/r9/revoke': () => {
        sessions = [{ ...(sessions[0] as StoredSession), rules: [] }];
        return { body: { ok: true } };
      },
    });
    await mount('/ui/sessions');
    await click(button(section('Signed two'), 'Revoke this rule'));
    expect(callsTo('POST', '/api/sessions/signed-2/rules/r9/revoke')).toHaveLength(1);
    expect(section('Signed two').textContent).toContain('No page scopes.');
  });
});

describe('ApprovalsPage', () => {
  const path = '/api/approvals/req-1';

  async function approveWithConflict(error: string) {
    serve({
      [`GET ${path}`]: {
        body: {
          id: 'req-1',
          adapterId: 'gdrive',
          selector: { resourceId: CASE_A, resourceType: 'file', includeDescendants: false },
          reason: 'Read a Drive file',
          session: { id: 'session-1', label: 'Drive session' },
          status: 'PENDING',
          csrfNonce: 'nonce-1',
        },
      },
      [`POST ${path}/approve`]: { status: 409, body: { error } },
    });
    await mount('/ui/approvals/req-1');
    await click(button(container, 'Approve'));
  }

  it('keeps a Drive request pending with a dedicated message when it cannot be verified', async () => {
    await approveWithConflict('resource_unverified');

    expect(find(container, '[role="alert"]').textContent).toBe(RESOURCE_UNVERIFIED);
    expect(find(container, '[role="status"]').textContent).toBe('Pending approval');
    expect(button(container, 'Approve').disabled).toBe(false);
    expect(button(container, 'Deny').disabled).toBe(false);
    const post = {
      method: 'POST',
      path: `${path}/approve`,
      body: { csrfNonce: 'nonce-1' },
      csrf: CSRF,
    };
    expect(callsTo('POST', post.path)).toEqual([post]);
    await click(button(container, 'Approve'));
    expect(callsTo('POST', post.path)).toEqual([post, post]);
  });

  it('keeps the existing message for an approval that is already closed', async () => {
    await approveWithConflict('approval_closed');
    expect(find(container, '[role="alert"]').textContent).toBe(
      'This request was already handled, or the conversation is inactive.',
    );
  });
});
