// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApprovalsPage } from '../src/pages/ApprovalsPage.js';
import { BindPage } from '../src/pages/BindPage.js';
import { SessionsPage } from '../src/pages/SessionsPage.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const notion = { id: 'notion', displayName: 'Notion', configured: true, status: 'active' };
const gdrive = { id: 'gdrive', displayName: 'Google Drive', configured: true, status: 'active' };
const folder = {
  resourceId: 'CaseSensitiveFolder',
  resourceType: 'folder',
  title: 'Reports',
  hasChildren: true,
};
const file = {
  resourceId: 'CaseSensitiveFile',
  resourceType: 'file',
  title: 'Quarterly report',
  hasChildren: false,
};
const allowed = { count: 1, items: [{ adapterId: 'gdrive', label: '[masked]' }] };
const csrfToken = 'csrf-canary';
const ticket = 'bind-ticket-canary';
const calls: { method: string; path: string; body: unknown; csrf: string | null }[] = [];
let replies: Record<string, object>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls.length = 0;
  replies = { 'GET /api/session': { user: { id: 'owner', label: 'Owner' }, csrfToken } };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body, csrf: new Headers(init?.headers).get('X-CSRF-Token') });
      const result = replies[`${method} ${path}`];
      return Response.json(result ?? { error: 'unexpected request' }, {
        status: result ? 200 : 500,
      });
    }),
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(page: ReactElement, path: string) {
  window.history.replaceState(null, '', path);
  await act(async () => root.render(page));
}

function element<T extends HTMLElement>(selector: string) {
  const found = container.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

function button(label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (item) => item.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

async function submit(name: string, value: string) {
  const input = element<HTMLInputElement>(`input[name="${name}"]`);
  input.value = value;
  await act(async () => {
    input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

it('searches Drive titles separately from URL browsing, drills down and saves a selected result', async () => {
  Object.assign(replies, {
    [`GET /api/bind?ticket=${ticket}`]: { adapters: [gdrive, notion], existingRules: [] },
    'POST /api/bind/search': { results: [folder] },
    'POST /api/bind/browse': { root: folder, children: [file] },
    'POST /api/bind': { ok: true, ruleCount: 1, allowed },
  });
  await mount(createElement(BindPage), `/ui/bind?ticket=${ticket}`);
  const urlForm = element<HTMLInputElement>('input[name="url"]').form;
  const queryForm = element<HTMLInputElement>('input[name="query"]').form;
  expect(queryForm).not.toBe(urlForm);
  expect(queryForm?.textContent).toContain('Search Google Drive by title');

  await submit('query', 'Reports');
  expect(calls.at(-1)).toEqual({
    method: 'POST',
    path: '/api/bind/search',
    body: { ticket, adapterId: 'gdrive', query: 'Reports' },
    csrf: csrfToken,
  });
  expect(calls.some(({ path }) => path === '/api/bind/browse')).toBe(false);

  await act(async () => button('Show contents').click());
  expect(calls.at(-1)?.body).toEqual({ ticket, adapterId: 'gdrive', url: folder.resourceId });
  expect(container.textContent).toContain(file.title);

  await submit('url', `https://drive.google.com/drive/folders/${folder.resourceId}`);
  expect(calls.at(-1)?.path).toBe('/api/bind/browse');
  const results = [...container.querySelectorAll('fieldset')].find((field) =>
    field.textContent?.startsWith('Search results'),
  );
  const checkbox = results?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox).toBeTruthy();
  await act(async () => checkbox?.click());
  await act(async () => button('Save scope').click());
  expect(calls.at(-1)).toMatchObject({
    method: 'POST',
    path: '/api/bind',
    body: {
      ticket,
      rules: [
        {
          adapterId: 'gdrive',
          selector: {
            resourceId: folder.resourceId,
            resourceType: 'folder',
            includeDescendants: false,
          },
          displayLabel: folder.title,
        },
      ],
    },
  });
  expect(container.textContent).toContain('Scope saved.');
  expect(container.textContent).toContain('Allowed 1 item.');
  expect(container.textContent).toContain('[masked] (Google Drive)');
});

it('searches through SessionsPage and clears results on service change', async () => {
  Object.assign(replies, {
    'GET /api/sessions': { sessions: [] },
    'GET /api/status': { adapters: [gdrive, notion] },
    'POST /api/sessions/search': { results: [folder] },
  });
  await mount(createElement(SessionsPage), '/ui/sessions');
  expect(container.querySelectorAll('input[name="query"]')).toHaveLength(2);
  await submit('query', 'Reports');
  expect(calls.at(-1)).toEqual({
    method: 'POST',
    path: '/api/sessions/search',
    body: { adapterId: 'gdrive', query: 'Reports' },
    csrf: csrfToken,
  });
  expect(container.textContent).toContain('Reports');

  const service = element<HTMLSelectElement>('select');
  await act(async () => {
    service.value = 'notion';
    service.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(container.textContent).toContain('Search Notion by title');
  expect(container.textContent).not.toContain('Reports');
  replies['POST /api/sessions/search'] = { results: [] };
  await submit('query', 'No match');
  expect(calls.at(-1)?.body).toEqual({ adapterId: 'notion', query: 'No match' });
  expect(container.textContent).toContain('No matching items.');
});

it('shows the masked summary the server returns after approving an expansion', async () => {
  const approval = {
    id: 'request',
    adapterId: 'gdrive',
    reason: 'Read a report',
    status: 'PENDING',
    selector: { resourceId: file.resourceId, resourceType: 'file', includeDescendants: false },
    session: { id: 'session', label: 'Planning' },
    csrfNonce: 'nonce',
  };
  Object.assign(replies, {
    'GET /api/approvals/request': approval,
    'POST /api/approvals/request/approve': { ok: true, status: 'APPROVED', allowed },
  });
  await mount(createElement(ApprovalsPage, { id: approval.id }), '/ui/approvals/request');
  await act(async () => button('Approve').click());
  expect(calls.at(-1)).toEqual({
    method: 'POST',
    path: '/api/approvals/request/approve',
    body: { csrfNonce: 'nonce' },
    csrf: csrfToken,
  });
  expect(container.textContent).toContain('Approved.');
  expect(container.textContent).toContain('Allowed 1 item.');
  expect(container.textContent).toContain('[masked] (Google Drive)');
});
