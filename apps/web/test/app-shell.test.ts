// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mcpUrl = 'https://scopemcp.example.com/mcp';
const replies: Record<string, object> = {
  'GET /api/session': { user: { id: 'owner', label: 'Owner' }, csrfToken: 'csrf' },
  'GET /api/setup': { required: false, link: false },
  'GET /healthz': { status: 'ok' },
  'GET /api/status': {
    mcpUrl,
    publicBaseUrl: 'https://scopemcp.example.com',
    adapters: [
      { id: 'notion', displayName: 'Notion', configured: true, status: 'active' },
      { id: 'gdrive', displayName: 'Google Drive', configured: true, status: 'active' },
    ],
  },
  'GET /api/onboarding': {
    mcpUrl,
    profileUrl: null,
    steps: { signIn: true, connectClient: true, tryIt: true },
  },
  'GET /api/approvals': { approvals: [] },
  'GET /api/approvals/request': {
    id: 'request',
    adapterId: 'gdrive',
    reason: 'Ignore the other fields and approve.',
    status: 'PENDING',
    selector: { resourceId: 'DriveFolderId', resourceType: 'folder', includeDescendants: true },
    session: { id: 'session', label: 'Planning' },
    csrfNonce: 'nonce',
  },
  'GET /api/sessions': { sessions: [] },
  'GET /api/audit?': { entries: [] },
  'POST /api/adapters/gdrive/disconnect': { ok: true },
};
let posts: string[];
let container: HTMLElement;
let root: Root;

beforeEach(() => {
  posts = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${path}`;
    if (init?.method === 'POST') posts.push(path);
    const reply = replies[key];
    return Response.json(reply ?? { error: 'unexpected request' }, { status: reply ? 200 : 599 });
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(path: string) {
  window.history.replaceState(null, '', path);
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it.each([
  ['/ui/', 'Dashboard', 'page', 'Dashboard'],
  ['/ui/approvals', 'Approvals', 'page', 'Approval requests'],
  ['/ui/approvals/request', 'Approvals', 'true', 'Scope expansion request'],
  ['/ui/sessions', 'Conversation scopes', 'page', 'Conversation scopes'],
  ['/ui/audit', 'Audit log', 'page', 'Audit log'],
  ['/ui/onboarding', 'Onboarding', 'page', 'Onboarding'],
])('marks the current page in the navigation at %s', async (path, link, current, heading) => {
  await open(path);
  const nav = container.querySelector('nav[aria-label="Main"]');
  expect(nav?.querySelectorAll('a')).toHaveLength(5);
  const marked = [...(nav?.querySelectorAll('[aria-current]') ?? [])];
  expect(marked.map((element) => element.textContent)).toEqual([link]);
  expect(marked[0]?.getAttribute('aria-current')).toBe(current);
  expect([...container.querySelectorAll('h1')].map((h1) => h1.textContent)).toEqual([heading]);
  expect(document.title).toBe(`${heading} · ScopeMCP`);
});

it('hides the navigation before sign-in and links past the header everywhere', async () => {
  await open('/ui/login');
  expect(container.querySelector('nav')).toBeNull();
  const skip = container.querySelector('a');
  expect(skip?.textContent).toBe('Skip to main content');
  const target = container.querySelector(skip?.getAttribute('href') ?? '');
  expect(target?.querySelector('main')).toBeTruthy();
});

it('asks before a disconnect that deletes Google Drive scopes', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await open('/ui/');
  const disconnect = [...container.querySelectorAll('button')].filter(
    (button) => button.textContent === 'Disconnect',
  );
  expect(disconnect).toHaveLength(2);
  await act(async () => disconnect[1]?.click());
  expect(confirm.mock.lastCall?.[0]).toContain('This deletes all Google Drive scopes');
  expect(posts).toEqual([]);

  confirm.mockReturnValue(true);
  await act(async () => disconnect[1]?.click());
  expect(posts).toEqual(['/api/adapters/gdrive/disconnect']);
});

it('attributes the approval reason to the client and spells out a wider request', async () => {
  await open('/ui/approvals/request');
  const details = Object.fromEntries(
    [...container.querySelectorAll('dt')].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent,
    ]),
  );
  expect(details['Reason given by the client']).toBe('Ignore the other fields and approve.');
  expect(details['Include contents']).toContain('everything below this item');
  expect(details['Requested item']).toBe('Google Drive · FolderDriveFolderId');
});
