import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@scopemcp/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLegacyDatabase } from '../../../packages/core/test/support/legacy-database.js';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import { parseSetupCode } from '../src/config.js';
import { SETUP_CODE_MAX_FAILURES, SETUP_CODE_WINDOW_MS } from '../src/notion-sign-in.js';
import { startServer } from '../src/server.js';
import { BASE, httpFetcher, json, makeApp, setupAdmin, TEST_SETUP_CODE } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scopemcp-setup-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('accepts printable ASCII codes of at least 16 characters and rejects whitespace', () => {
  expect(parseSetupCode(undefined)).toBeUndefined();
  expect(parseSetupCode('')).toBeUndefined();
  expect(parseSetupCode('1234567890ABC!~?')).toBe('1234567890ABC!~?');
  for (const code of [
    'x'.repeat(15),
    '1234567890abcdef\n',
    '1234567890abcdef ',
    '1234567890abcdefé',
  ]) {
    expect(() => parseSetupCode(code)).toThrow('SETUP_CODE must be 16 to 512 printable ASCII');
  }
});

it('locks setup in SQLite across restart and permits the correct code when the window passes', async () => {
  const logs = ['log', 'info', 'warn', 'error'].map((level) =>
    vi.spyOn(console, level as 'log' | 'info' | 'warn' | 'error').mockImplementation(() => {}),
  );
  const mock = await startMockNotionUpstream({ http: false });
  let now = Date.now();
  const make = () =>
    makeApp({
      dbPath: join(dir, 'setup.db'),
      setupCode: TEST_SETUP_CODE,
      clock: () => now,
      notionMcpUrl: mock.mcpUrl,
      fetch: mock.fetch,
    });
  let app = make();
  const submit = (setupCode?: string) => app.fetch('/api/setup', json({ setupCode }));
  const wrongCode = 'incorrect-setup-secret';
  try {
    expect((await app.fetch('/api/setup', { method: 'POST', body: 'text' })).status).toBe(415);
    expect((await app.fetch('/api/setup', { ...json({}), body: '{' })).status).toBe(400);
    expect((await submit()).status).toBe(403);
    for (let i = 1; i < SETUP_CODE_MAX_FAILURES; i++) {
      const response = await submit(wrongCode);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'invalid_setup_code' });
    }
    const blocked = await submit(wrongCode);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('900');
    expect(blocked.headers.get('Cache-Control')).toBe('no-store');
    app.db.$client.close();
    app = make();
    expect((await submit(TEST_SETUP_CODE)).status).toBe(429);
    now += SETUP_CODE_WINDOW_MS;
    expect((await submit(wrongCode)).status).toBe(403);
    const correct = await submit(TEST_SETUP_CODE);
    expect(correct.status).toBe(200);
    expect((await correct.json()).authorizationUrl).toMatch(`${mock.url}/authorize?`);
    expect(correct.headers.get('Set-Cookie')).toMatch(/scopemcp_signin=.+HttpOnly/);
    expect(await app.db.$count(schema.setupCodeFailures)).toBe(1);

    setupAdmin(app, now);
    const completed = await submit(TEST_SETUP_CODE);
    expect(completed.status).toBe(409);
    expect(await completed.json()).toEqual({ error: 'setup_completed' });
    expect(await app.db.$count(schema.setupCodeFailures)).toBe(0);
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(wrongCode);
      expect(JSON.stringify(log.mock.calls)).not.toContain(TEST_SETUP_CODE);
    }
  } finally {
    app.db.$client.close();
    await mock.close();
  }
});

it('fails closed when the app has no configured setup code', async () => {
  const app = makeApp();
  try {
    const response = await app.fetch('/api/setup', json({ setupCode: TEST_SETUP_CODE }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'setup_code_not_configured',
      message: expect.stringContaining('SETUP_CODE'),
    });
  } finally {
    app.db.$client.close();
  }
});

it.each([false, true])(
  'prints a one-time startup setup code when needed (legacy=%s)',
  async (legacy) => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const mock = await startMockNotionUpstream({ http: false });
    const config = {
      host: '127.0.0.1',
      port: 0,
      databasePath: join(dir, 'startup.db'),
      webDist: dir,
      publicBaseUrl: BASE,
      notionMcpUrl: mock.mcpUrl,
    };

    if (legacy) createLegacyDatabase(config.databasePath);
    const start = (setupCode?: string) =>
      startServer({ ...config, setupCode }, { fetch: mock.fetch });
    const codes = () =>
      output.mock.calls
        .flat()
        .filter((line) => typeof line === 'string' && line.startsWith('Setup code: ')) as string[];

    let server = await start(TEST_SETUP_CODE);
    try {
      expect(codes()).toEqual([]);
      await server.close();

      server = await start();
      expect(codes()).toHaveLength(1);
      const code = codes()[0]?.slice('Setup code: '.length) ?? '';
      expect(code).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect((await httpFetcher(server.url)('/api/setup', json({ setupCode: code }))).status).toBe(
        200,
      );
      if (legacy) {
        server.db.update(schema.users).set({ notionUserIdHash: 'linked-legacy' }).run();
      } else {
        setupAdmin(server);
      }
      await server.close();
      output.mockClear();

      server = await start();
      expect(codes()).toEqual([]);
      expect((await httpFetcher(server.url)('/api/setup', json({ setupCode: code }))).status).toBe(
        409,
      );
    } finally {
      await server.close();
      await mock.close();
    }
  },
);
