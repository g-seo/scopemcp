// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import type { OnboardingStatus } from '../src/api.js';
import { SUGGESTED_PROMPT } from '../src/components/Onboarding.js';
import { OnboardingPage } from '../src/pages/OnboardingPage.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const publicBaseUrl = 'https://scopemcp.example.com';
const mcpUrl = `${publicBaseUrl}/mcp`;
const stepNames = ['Sign in with Notion', 'Connect a client', 'Try it'];
const initialSteps = { signIn: true, connectClient: false, tryIt: false };
const checkboxKey = 'scopemcp.onboarding.v3';
let status: OnboardingStatus;
let statusCode: number;
let reads: number;
let unexpected: string[];
let root: Root;
let container: HTMLElement;
let clipboard: PropertyDescriptor | undefined;
const writeText = vi.fn(async (_text: string) => {});

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  status = { mcpUrl, profileUrl: null, steps: { ...initialSteps } };
  statusCode = 200;
  reads = 0;
  unexpected = [];
  writeText.mockClear();
  clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    switch (key) {
      case 'GET /api/session':
        return Response.json({
          user: { id: 'owner', label: 'Signed in with Notion' },
          csrfToken: 'csrf',
        });
      case 'GET /api/onboarding':
        reads++;
        return Response.json(statusCode === 200 ? status : { error: 'unauthenticated' }, {
          status: statusCode,
        });
      case 'GET /api/status':
        return Response.json({
          mcpUrl,
          publicBaseUrl,
          adapters: [
            { id: 'notion', displayName: 'Notion', configured: true, status: 'active' },
            {
              id: 'gdrive',
              displayName: 'Google Drive',
              configured: false,
              status: 'not_configured',
            },
          ],
        });
      case 'GET /healthz':
        return Response.json({ status: 'ok' });
      default:
        unexpected.push(key);
        return Response.json({ error: 'unexpected request' }, { status: 599 });
    }
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
  expect(unexpected).toEqual([]);
});

async function mount(path: string, element: ReactNode = createElement(App)) {
  window.history.replaceState(null, '', path);
  await act(async () => root.render(element));
}

function find<T extends Element>(selector: string, scope: ParentNode = container) {
  const element = scope.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}

async function click(label: string, scope: ParentNode = container) {
  const button = [...scope.querySelectorAll('button')].find((entry) => entry.textContent === label);
  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => button.click());
}

async function waitFor(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {});
      assertion();
    },
    { interval: 5 },
  );
}

it('puts the three revisitable steps ahead of the existing dashboard and checklist', async () => {
  await mount('/ui/');
  const region = find('[aria-labelledby="onboarding-heading"]');
  const headings = [...container.querySelectorAll('h2')].map((heading) => heading.textContent);
  expect(headings).toEqual([
    'Get started',
    'MCP connection URL',
    'Service connections',
    'Protection boundary checklist',
  ]);
  expect([...region.querySelectorAll('.step button')].map((button) => button.textContent)).toEqual(
    stepNames,
  );
  expect(find('[aria-current="step"]', region).textContent).toBe('Connect a client');
  await click('Sign in with Notion', region);
  expect(region.textContent).toContain('Notion is connected.');
  await click('Connect a client', region);
  expect(find('a[href="#protection-boundary"]', region)).toBeTruthy();
  await click('Try it', region);
  expect(find('pre code', region).textContent).toBe(SUGGESTED_PROMPT);
  await click('Copy prompt', region);
  expect(writeText).toHaveBeenCalledWith(SUGGESTED_PROMPT);
  expect(container.textContent).toContain('Notion · Connected');
  expect(container.textContent).toContain('Google Drive · Server setup required');
  expect(find('a[href="/ui/onboarding"]')).toBeTruthy();

  const checklist = find('#protection-boundary');
  expect(checklist.querySelectorAll('input[type="checkbox"]')).toHaveLength(5);
  await act(async () => find<HTMLInputElement>('input', checklist).click());
  expect(localStorage.getItem(checkboxKey)).toBe('10000');
});

it('keeps finished dashboard onboarding collapsed and available to revisit', async () => {
  status.steps = { signIn: true, connectClient: true, tryIt: true };
  await mount('/ui/');
  const details = find<HTMLDetailsElement>('.onboarding > details');
  expect(details.open).toBe(false);
  expect([...details.querySelectorAll('.step button')].map((button) => button.textContent)).toEqual(
    stepNames,
  );
  await act(async () => find<HTMLElement>('summary', details).click());
  expect(details.open).toBe(true);
  await click('Try it', details);
  expect(details.textContent).toContain('ScopeMCP received the first tool call.');
});

it('provides client-specific instructions and restores the inline security checklist', async () => {
  localStorage.setItem(checkboxKey, '10000');
  await mount('/ui/onboarding', createElement(OnboardingPage, { pollMs: 5 }));
  const panel = find('#onboarding-panel');
  expect(panel.textContent).toContain('Settings > Connectors > Add custom connector');
  expect(find('code', panel).textContent).toBe(mcpUrl);
  await click('Copy MCP URL', panel);
  expect(writeText).toHaveBeenLastCalledWith(mcpUrl);

  await click('ChatGPT', panel);
  for (const item of ['Settings > Apps > Advanced settings', 'Developer mode', 'Create', 'OAuth']) {
    expect(panel.textContent).toContain(item);
  }
  expect(find('code', panel).textContent).toBe(mcpUrl);
  await click('Copy MCP URL', panel);
  expect(writeText).toHaveBeenCalledTimes(2);

  await click('Local clients', panel);
  expect(find('a[href="/ui/sessions"]', panel).textContent).toBe('Open Conversation scopes');
  expect(panel.textContent).not.toContain('Copy Profile URL');
  status.profileUrl = `${mcpUrl}/p/profile`;
  await waitFor(() => expect(find('code', panel).textContent).toBe(status.profileUrl));
  await click('Copy Profile URL', panel);
  expect(writeText).toHaveBeenLastCalledWith(status.profileUrl);

  const checklist = find('#protection-boundary', panel);
  expect(checklist.querySelectorAll('input')).toHaveLength(5);
  expect(find<HTMLInputElement>('input', checklist).checked).toBe(true);
  const second = checklist.querySelectorAll('input')[1];
  await act(async () => second?.click());
  expect(localStorage.getItem(checkboxKey)).toBe('11000');
});

it('polls new progress, advances the current step and stops when complete', async () => {
  status.steps.signIn = false;
  await mount('/ui/onboarding', createElement(OnboardingPage, { pollMs: 5 }));
  const href = window.location.href;
  const current = () => find('[aria-current="step"]').textContent;
  const badges = () =>
    [...container.querySelectorAll('.step .badge')].map((badge) => badge.textContent);
  expect(current()).toBe('Sign in with Notion');

  status.steps.signIn = true;
  await waitFor(() => expect(current()).toBe('Connect a client'));
  status.steps.connectClient = true;
  await waitFor(() => expect(badges()).toEqual(['Done', 'Done', 'Current']));
  expect(current()).toBe('Try it');
  expect(find('pre code').textContent).toBe(SUGGESTED_PROMPT);
  status.steps.tryIt = true;
  await waitFor(() => expect(badges()).toEqual(['Done', 'Done', 'Done']));
  expect(container.querySelector('[aria-current="step"]')).toBeNull();
  expect(container.textContent).toContain('ScopeMCP received the first tool call.');
  expect(window.location.href).toBe(href);
  const completedReads = reads;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(reads).toBe(completedReads);
});

it('stops on session expiry and links back to sign-in', async () => {
  await mount('/ui/onboarding', createElement(OnboardingPage, { pollMs: 5 }));
  statusCode = 401;
  const signInSelector = 'a[href="/ui/login?next=%2Fui%2Fonboarding"]';
  await waitFor(() => expect(find(signInSelector).textContent).toBe('Sign in again'));
  const expiredReads = reads;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(reads).toBe(expiredReads);
});

it.each([
  ['light', 'dark'],
  ['dark', 'light'],
] as const)('overrides a %s device theme and follows the device again', async (device, other) => {
  let matches = device === 'dark';
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return matches;
    },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  await mount('/ui/onboarding');
  const toggle = find<HTMLButtonElement>('header button');
  const press = () => act(async () => toggle.click());
  const label = () => toggle.getAttribute('aria-label');
  expect(label()).toBe(`Switch to ${other} theme`);

  await press();
  expect(document.documentElement.dataset.theme).toBe(other);
  expect(localStorage.getItem('scopemcp.theme')).toBe(other);
  expect(label()).toBe(`Switch to ${device} theme`);

  // Switching back matches the device, so the page follows later device changes too.
  await press();
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(localStorage.getItem('scopemcp.theme')).toBe('system');
  matches = !matches;
  await act(async () => {
    for (const listener of listeners) listener();
  });
  expect(label()).toBe(`Switch to ${device} theme`);
});
