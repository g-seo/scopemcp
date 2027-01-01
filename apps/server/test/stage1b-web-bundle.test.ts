import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { beforeAll, expect, it } from 'vitest';
import { makeApp } from './helpers.js';

const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const sessionsPage = fileURLToPath(
  new URL('../../web/src/pages/SessionsPage.tsx', import.meta.url),
);
const SLUG_TAKEN =
  'This slug is already in use. If the profile was revoked, reactivate it with Edit scope in the list below.';
const REVOKED_PROFILE_HINT =
  'This profile was revoked. You cannot create a new profile with the same slug. Save its scope again in Edit scope to reactivate it.';
const required = [
  SLUG_TAKEN,
  REVOKED_PROFILE_HINT,
  'Turn off the built-in Notion connector in Claude and ChatGPT settings. Built-in connectors bypass ScopeMCP scopes.',
  'Turn off unified search in Claude and ChatGPT. Unified search can search every connected service.',
  'Turn off cross-chat memory in Claude and ChatGPT. Content from other conversations can carry over into this conversation.',
  'Use only the ScopeMCP custom connector.',
  'Enter this URL as a custom connector in Claude or ChatGPT.',
  'This link cannot be used. Request a new setup link in Claude or ChatGPT.',
  'Scope saved. Return to your Claude or ChatGPT conversation.',
  'Claude conversation',
  'ChatGPT conversation',
  'Profile URL',
  'Signed session code',
  'Create Profile URL',
  '/mcp/p/',
  'Copy URL',
  'Create signed session',
  'Show session code',
  'Copy session code',
  'Reset client binding',
  'Edit scope',
  'Revoke entire session',
  '/api/profiles',
  '/api/signed-sessions',
  '/reset-client',
  '/api/sessions/browse',
];
const forbidden = [
  'Request a new setup link in Claude.',
  'Return to your Claude conversation',
  'custom connector in Claude.',
  'connector in Claude settings',
];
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

it.each(required)('includes %s in the built UI', (value) => {
  expect(bundle).toContain(value);
});

it.each(forbidden)('omits obsolete copy %s from the built UI', (value) => {
  expect(bundle).not.toContain(value);
});

it('contains no Hangul in the built UI', () => {
  expect(bundle).not.toMatch(/[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/);
});

it('serves the built UI and JavaScript through the gateway', async () => {
  const app = makeApp({ webDist });
  try {
    const routes = [
      '/ui/',
      '/ui/sessions',
      '/ui/bind?ticket=x',
      '/ui/approvals/abc',
      '/ui/audit',
      '/ui/setup',
      '/ui/onboarding',
      '/ui/login',
      '/ui/approvals',
    ];
    const index = readFileSync(join(webDist, 'index.html'), 'utf8');
    for (const path of routes) {
      const response = await app.fetch(path);
      expect(response.status, path).toBe(200);
      const text = await response.text();
      expect(text).toContain('<div id="root"></div>');
      expect(text).toBe(index);
    }
    const asset = index.match(/src="(\/ui\/assets\/[^"]+\.js)"/)?.[1];
    if (!asset) throw new Error('Missing JavaScript asset in the served UI');
    const response = await app.fetch(asset);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toMatch(/javascript/);
    expect(await response.text()).toBe(
      readFileSync(join(webDist, asset.slice('/ui/'.length)), 'utf8'),
    );
    const stylesheet = index.match(/href="(\/ui\/assets\/[^"]+\.css)"/)?.[1];
    if (!stylesheet) throw new Error('Missing stylesheet in the served UI');
    const css = await app.fetch(stylesheet);
    expect(css.status).toBe(200);
    expect(css.headers.get('Content-Type')).toMatch(/text\/css/);
    expect(Buffer.from(await css.arrayBuffer())).toEqual(
      readFileSync(join(webDist, stylesheet.slice('/ui/'.length))),
    );
  } finally {
    app.db.$client.close();
  }
});

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

it('validates the slug in createProfile instead of with outside-form input attributes', () => {
  const source = readFileSync(sessionsPage, 'utf8');
  const input = between(source, '<input\n                value={slug}', '/>');
  expect(input).toContain('onChange={(event) => setSlug(event.target.value)}');
  expect(input).toContain('maxLength={64}');
  expect(input).not.toMatch(/\brequired\b/);
  expect(input).not.toMatch(/\bpattern\b/);

  const createProfile = between(source, 'async function createProfile(', '\n  }\n');
  const validation = createProfile.search(/new RegExp\(`\^\$\{SLUG_PATTERN\}\$`\)\.test\(slug\)/);
  const request = createProfile.indexOf("api<{ mcpUrl: string; error?: string }>('/api/profiles'");
  expect(validation).toBeGreaterThanOrEqual(0);
  expect(request).toBeGreaterThan(validation);
  expect(createProfile.slice(validation, request)).toContain('setError(INVALID_SLUG);');
  // Drive verification can also return HTTP 409, so only slug_taken shows the slug message.
  const conflict = between(
    createProfile,
    "if (status === 409 && data.error === 'slug_taken') {",
    '}',
  );
  expect(conflict).toContain('setError(SLUG_TAKEN);');
  expect(createProfile.match(/SLUG_TAKEN/g)).toHaveLength(1);
  expect(source).toContain(`const SLUG_TAKEN =\n  '${SLUG_TAKEN}';`);
});

it('shows the revoked-profile hint on the card before the scope editor opens', () => {
  const source = readFileSync(sessionsPage, 'utf8');
  const card = between(source, '{sessions?.map((session) => {', '\n      })}');
  const guard = "{bindingKind === 'profile_url' && session.status === 'revoked' && (";
  const hint = between(card, guard, ')}');
  expect(hint).toContain(`'${REVOKED_PROFILE_HINT}'`);
  const editor = card.indexOf('{editing === session.id && (');
  expect(editor).toBeGreaterThan(card.indexOf(guard));
  expect(card.slice(editor)).not.toContain(REVOKED_PROFILE_HINT);
  expect(card.split(REVOKED_PROFILE_HINT)).toHaveLength(2);
});

it('ships less than 20 KiB of gzip-compressed CSS without framework dependencies', () => {
  const assets = join(webDist, 'assets');
  const cssFiles = readdirSync(assets).filter((file) => file.endsWith('.css'));
  expect(cssFiles.length).toBeGreaterThan(0);
  const gzipSize = cssFiles.reduce(
    (size, file) => size + gzipSync(readFileSync(join(assets, file))).length,
    0,
  );
  expect(gzipSize).toBeLessThan(20_480);

  const root = join(import.meta.dirname, '../../..');
  const frameworks =
    /^(?:tailwindcss|bootstrap|bulma|@mui\/|@chakra-ui\/|@mantine\/|antd|styled-components|@emotion\/|daisyui|@radix-ui\/|sass|less|postcss)/i;
  for (const dir of ['', 'apps/web', 'apps/server', 'apps/worker']) {
    const { dependencies, devDependencies } = JSON.parse(
      readFileSync(join(root, dir, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(
      Object.keys({ ...dependencies, ...devDependencies }).filter((name) => frameworks.test(name)),
    ).toEqual([]);
    if (dir === 'apps/web')
      expect(Object.keys(dependencies ?? {}).sort()).toEqual(['react', 'react-dom']);
  }
});
