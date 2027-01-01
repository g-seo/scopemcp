import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { approvalCardHtml } from '../../server/src/approval-card.js';
import { PAGE_CSS, PAGE_TOKENS_CSS } from '../../server/src/page-style.js';
import {
  authorizeQuery,
  makeApp,
  pkce,
  registerClient,
  setupAdmin,
} from '../../server/test/helpers.js';
import { AppHeader } from '../src/components/AppHeader.js';
import { applyTheme, readTheme, THEME_STORAGE_KEY } from '../src/theme.js';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1"';
const tones = ['success', 'warning', 'danger', 'info'];

function tokens(source: string) {
  const root = source.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
  return Object.fromEntries(
    Array.from(root.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [
      name,
      value?.trim(),
    ]),
  );
}

const webTokens = tokens(css);

it('shares the color, typography, spacing, and radius tokens with gateway HTML', () => {
  const serverTokens = tokens(PAGE_TOKENS_CSS);
  const required = [
    ...[
      'bg',
      'surface',
      'surface-2',
      'text',
      'text-muted',
      'border',
      'border-strong',
      'accent',
      'accent-contrast',
      'focus',
      ...tones.flatMap((tone) => [tone, `${tone}-bg`]),
    ].map((name) => `--color-${name}`),
    ...[1, 2, 3, 4, 5, 6].map((size) => `--space-${size}`),
    '--font-sans',
    '--font-mono',
    '--text-sm',
    '--text-base',
    '--text-lg',
    '--text-xl',
    '--radius-sm',
    '--radius-md',
    '--radius-lg',
  ];
  expect(Object.keys(serverTokens)).toEqual(expect.arrayContaining(required));
  for (const [name, value] of Object.entries(serverTokens))
    expect(webTokens[name], name).toBe(value);
  for (const [name, value] of Object.entries(webTokens)) {
    if (name.startsWith('--color-')) {
      expect(value, name).toMatch(/^light-dark\(#[\da-f]{6},\s*#[\da-f]{6}\)$/i);
    }
  }
  expect(webTokens['--font-sans']).toContain('system-ui');
  expect(webTokens['--font-mono']).toContain('ui-monospace');
});

function luminance(color: string) {
  const channels = [1, 3, 5].map(
    (start) => Number.parseInt(color.slice(start, start + 2), 16) / 255,
  );
  const [red = 0, green = 0, blue = 0] = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

const textPairs: [string, string][] = [
  ...['text', 'text-muted', 'accent'].flatMap((fg) =>
    ['bg', 'surface', 'surface-2'].map((bg): [string, string] => [fg, bg]),
  ),
  ['accent-contrast', 'accent'],
  ['accent', 'info-bg'],
  ...tones.flatMap((tone): [string, string][] => [
    [tone, `${tone}-bg`],
    [tone, 'surface'],
  ]),
];
const controlPairs = ['border-strong', 'focus', 'accent'].flatMap((fg) =>
  ['bg', 'surface', 'surface-2', 'info-bg'].map((bg): [string, string] => [fg, bg]),
);

it.each(['light', 'dark'])('meets AA text and control contrast in %s mode', (theme) => {
  function color(name: string) {
    const colors = webTokens[`--color-${name}`]?.match(/#[\da-f]{6}/gi);
    const result = colors?.[theme === 'light' ? 0 : 1];
    if (!result) throw new Error(`Missing a color for ${name}`);
    return luminance(result);
  }
  function ratio(fg: string, bg: string) {
    const a = color(fg);
    const b = color(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  for (const [fg, bg] of textPairs)
    expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  for (const [fg, bg] of controlPairs)
    expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
});

it('uses responsive layouts, system fonts and keyboard focus indicators', () => {
  for (const source of [css, PAGE_CSS]) {
    expect(source).toMatch(/:root\s*\{\s*color-scheme:\s*light dark/);
    expect(source).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--color-focus\)/);
    expect(source).toMatch(/\bcode\b[^{}]*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(source).not.toMatch(/@(?:font-face|import)\b|url\(\s*['"]?http/i);
    for (const [, amount, unit] of source.matchAll(
      /(?:^|[;{])\s*(?:min-)?(?:width|inline-size):\s*([\d.]+)(px|rem|em)/gm,
    )) {
      expect(Number(amount) * (unit === 'px' ? 1 : 16)).toBeLessThanOrEqual(360);
    }
  }
  expect(css).toMatch(/:root\[data-theme=['"]light['"]\]\s*\{\s*color-scheme:\s*light/);
  expect(css).toMatch(/:root\[data-theme=['"]dark['"]\]\s*\{\s*color-scheme:\s*dark/);
  expect(css).toMatch(/\.table-scroll\s*\{[^}]*overflow-x:\s*auto/);
  expect(index).toContain(viewport);
  expect(approvalCardHtml()).toContain(viewport);
  expect(approvalCardHtml()).toContain(PAGE_CSS);
});

it('renders styled sign-in, consent, and callback pages through the gateway', async () => {
  const app = makeApp();
  try {
    const owner = setupAdmin(app);
    const query = authorizeQuery(await registerClient(app.fetch), pkce());
    const authorize = `/authorize?${query}`;
    const pages = [
      await app.fetch('/api/auth/notion/callback'),
      await app.fetch(authorize),
      await app.fetch(authorize, { headers: { Cookie: owner.cookie } }),
    ];
    expect(pages.map((response) => response.status)).toEqual([400, 401, 200]);
    for (const response of pages) {
      const html = await response.text();
      expect(html).toContain(viewport);
      expect(html).toContain('<html lang="en">');
      expect(html).toContain(`<style>${PAGE_CSS}</style>`);
      expect(html).not.toContain('<script');
    }
  } finally {
    app.db.$client.close();
  }
});

it('provides three keyboard-operable theme choices and falls back to System', () => {
  const header = renderToStaticMarkup(createElement(AppHeader));
  expect(header).toContain('role="group" aria-label="Theme"');
  expect([...header.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1])).toEqual([
    'System',
    'Light',
    'Dark',
  ]);

  expect(readTheme()).toBe('system');
  expect(readTheme({ getItem: () => null })).toBe('system');
  expect(readTheme({ getItem: () => 'invalid' })).toBe('system');
  expect(
    readTheme({
      getItem: () => {
        throw new Error('Storage blocked');
      },
    }),
  ).toBe('system');
  expect(readTheme({ getItem: (key) => (key === THEME_STORAGE_KEY ? 'dark' : null) })).toBe('dark');

  const root = { dataset: {} } as HTMLElement;
  applyTheme('light', root);
  expect(root.dataset.theme).toBe('light');
  applyTheme('dark', root);
  expect(root.dataset.theme).toBe('dark');
  applyTheme('system', root);
  expect(root.dataset).not.toHaveProperty('theme');
});
