import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { repoRoot } from './support/wrangler.js';

const script = 'apps/worker/scripts/cpu-summary.mjs';
const fixture = (name: string) => `apps/worker/test/fixtures/cpu-summary/${name}`;
const tail = fixture('wrangler-tail.jsonl');
const window = fixture('mcp-window.jsonl');
const observability = fixture('observability-export.json');
const header = '| Route | Method | Samples | CPU p50 (ms) | CPU p99 (ms) | Notes |';
const execute = promisify(execFile);
const tempDirs: string[] = [];

async function run(...args: string[]) {
  const result = await execute(process.execPath, [script, ...args], { cwd: repoRoot }).then(
    (output) => ({ ...output, code: 0 }),
    (error: { stdout: string; stderr: string; code: number }) => error,
  );
  expect(result.stdout + result.stderr).not.toMatch(
    /CANARY|Bearer|smcp_|cookie|\?code=|Authorization/i,
  );
  return result;
}

async function summarize(...args: string[]) {
  const result = await run(...args);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout;
}

async function tempFile(content: string) {
  const dir = await mkdtemp(join(tmpdir(), 'scopemcp-cpu-'));
  tempDirs.push(dir);
  const file = join(dir, 'input.json');
  await writeFile(file, content);
  return file;
}

function rows(output: string) {
  return output
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('| ') && ![header, '| --- | --- | --- | --- | --- | --- |'].includes(line),
    );
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('worker CPU summary CLI', () => {
  it('summarizes all documented rows and separates invocation targets', async () => {
    const output = await summarize(tail);
    expect(output).toContain(header);
    expect(output).toContain('Records: 210 parsed, 0 malformed skipped');
    expect(output).toContain(
      'Request events: 208 summarized, 1 unrecognized route, 0 outside filter, 1 non-request',
    );
    expect(output).toContain('Durable Object invocations: 105 (CPU reported: 104)');
    expect(output).toContain('Forwarding Worker invocations: 104 (CPU reported: 103)');
    expect(output).toContain('Rows over the limit: 2');
    expect(output).toContain(
      '- Setup | POST `/api/setup` | Durable Object: 1 of 3 samples over 10 ms (max 12 ms)',
    );
    expect(rows(output)).toEqual([
      '| Setup | POST `/api/setup` | 3 | 6 | 12 | Durable Object; missing CPU: 0; over 10 ms: 1 |',
      '| Setup | POST `/api/setup` | 3 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
      '| Notion sign-in callback | GET `/api/auth/notion/callback` | 1 | 9 | 9 | Durable Object; missing CPU: 0 |',
      '| Notion sign-in callback | GET `/api/auth/notion/callback` | 0 | n/a | n/a | Forwarding Worker; missing CPU: 1 |',
      '| OAuth token issue | POST `/token` | 20 | 5.5 | 10 | Durable Object; missing CPU: 0 |',
      '| OAuth token issue | POST `/token` | 20 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
      '| OAuth refresh | POST `/token` | 20 | 4 | 4 | Durable Object; missing CPU: 0 |',
      '| OAuth refresh | POST `/token` | 20 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
      '| `tools/list` | POST `/mcp` | 20 | 3 | 3 | Durable Object; missing CPU: 0 |',
      '| `tools/list` | POST `/mcp` | 20 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
      '| `notion_search` | POST `/mcp` | 19 | 8 | 8 | Durable Object; missing CPU: 1; CPU limit errors: 1; non-2xx/3xx: 1 |',
      '| `notion_search` | POST `/mcp` | 20 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
      '| `notion_fetch` | POST `/mcp` | 20 | 7 | 7 | Durable Object; missing CPU: 0 |',
      '| `notion_fetch` | POST `/mcp` | 20 | 1 | 1 | Forwarding Worker; missing CPU: 0 |',
    ]);
  });

  it('accepts consecutive pretty-printed Wrangler events', async () => {
    const events = (await readFile(join(repoRoot, tail), 'utf8')).trim().split('\n');
    const pretty = events.map((line) => JSON.stringify(JSON.parse(line), null, 4)).join('\n');
    expect(await summarize(await tempFile(pretty))).toBe(await summarize(tail));
  });

  it('reads Observability exports including wrapped arrays and rounds milliseconds', async () => {
    const output = await summarize(observability);
    expect(rows(output)).toEqual([
      '| Notion sign-in callback | GET `/api/auth/notion/callback` | 2 | 3.88 | 4.5 | Durable Object; missing CPU: 0 |',
      '| Notion sign-in callback | GET `/api/auth/notion/callback` | 1 | 2.13 | 2.13 | Forwarding Worker; missing CPU: 0 |',
    ]);
    const events: unknown = JSON.parse(await readFile(join(repoRoot, observability), 'utf8'));
    for (const wrapper of [
      { events },
      { data: events },
      { result: { events } },
      { result: { events: { events } } },
    ]) {
      expect(await summarize(await tempFile(JSON.stringify(wrapper)))).toBe(output);
    }
  });

  it('filters by route and inclusive time window, labels unannotated requests, and combines files', async () => {
    const output = await summarize(
      '--label',
      'notion_search',
      '--since',
      '2027-01-02T10:00:00Z',
      '--until',
      '1798884300000',
      window,
    );
    expect(output).toContain('2 summarized, 0 unrecognized route, 4 outside filter, 0 non-request');
    expect(rows(output)).toEqual([
      '| `notion_search` | POST `/mcp` | 2 | 5.5 | 8 | Durable Object; missing CPU: 0 |',
    ]);
    expect(rows(await summarize('--route', '/token', window, window))).toEqual([
      '| OAuth token (unlabeled) | POST `/token` | 4 | 5 | 6 | Durable Object; missing CPU: 0 |',
    ]);
    const relabeled = rows(await summarize('--label', 'notion_fetch', tail));
    expect(relabeled).toHaveLength(2);
    expect(relabeled[0]).toContain('| `notion_fetch` | POST `/mcp` | 59 |');
  });

  it.each([
    [[3], '3', '3', 0],
    [[3, 8], '5.5', '8', 0],
    [[10], '10', '10', 0],
    [[10.01], '10.01', '10.01', 1],
    [Array.from({ length: 20 }, (_, i) => i + 1), '10.5', '20', 10],
    [Array.from({ length: 101 }, (_, i) => i + 1), '51', '100', 91],
  ])('calculates median and nearest-rank p99 for %j', async (values, p50, p99, over) => {
    const events = values.map((cpuTime) => ({
      cpuTime,
      event: { request: { path: '/api/setup?code=CANARY', method: 'post' } },
    }));
    const output = await summarize(await tempFile(JSON.stringify(events)));
    expect(output).toContain('Unknown-target invocations:');
    expect(output).toContain(`Rows over the limit: ${over ? 1 : 0}`);
    expect(rows(output)).toEqual([
      `| Setup | POST \`/api/setup\` | ${values.length} | ${p50} | ${p99} | Unknown target; missing CPU: 0${over ? `; over 10 ms: ${over}` : ''} |`,
    ]);
  });

  it('counts malformed records and recovers at the next event', async () => {
    const output = await summarize(fixture('malformed.jsonl'));
    expect(output).toContain('Records: 2 parsed, 3 malformed skipped');
    expect(rows(output)).toEqual([
      '| Setup | POST `/api/setup` | 2 | 4 | 5 | Durable Object; missing CPU: 0 |',
    ]);
  });

  it.each(['', ' \n\t'])('handles empty input %j', async (content) => {
    const output = await summarize(await tempFile(content));
    expect(output).toContain('Records: 0 parsed, 0 malformed skipped');
    expect(output).toContain('No matching request events.');
  });

  it('counts unrecognized paths for the Durable Object pre-check', async () => {
    const input = await tempFile(
      JSON.stringify({
        event: { request: { url: 'https://example.test/healthz', method: 'GET' } },
        entrypoint: 'ScopeMcpDurableObject',
        cpuTimeMs: 0,
      }),
    );
    const output = await summarize(input);
    expect(output).toContain('0 summarized, 1 unrecognized route');
    expect(output).toContain('Durable Object invocations: 1 (CPU reported: 1)');
    expect(output).toContain('No matching request events.');
  });

  it('uses recognized fields and skips untimed requests when filtering by time', async () => {
    const input = await tempFile(
      JSON.stringify([
        {
          cpuTime: -1,
          cpuTimeMs: '12',
          scopemcpLabel: 'token-issue',
          $metadata: { startTime: '2027-01-02T10:00:00Z' },
          $workers: {
            cpuTime: 6.25,
            event: { request: { path: '/mcp', method: 'CANARY-method' } },
            entrypoint: 'CANARY-entrypoint',
          },
        },
        { cpuTime: 20, event: { request: { path: '/mcp', method: 'POST' } } },
      ]),
    );
    const output = await summarize('--since', '2027-01-02T10:00:00Z', input);
    expect(output).toContain('1 summarized, 0 unrecognized route, 1 outside filter, 0 non-request');
    expect(rows(output)).toEqual([
      '| MCP (unlabeled) | OTHER `/mcp` | 1 | 6.25 | 6.25 | Forwarding Worker; missing CPU: 0 |',
    ]);
  });

  it.each(
    [
      ['--CANARY', tail],
      [],
      ['--since'],
      ['--since', 'nope', tail],
      ['--label', 'CANARY', tail],
      ['--route', '/ui/CANARY', tail],
      ['--since', '2', '--until', '1', tail],
    ].map((args) => ({ args })),
  )('rejects invalid arguments $args', async ({ args }) => {
    const result = await run(...args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/^cpu-summary: invalid arguments:/);
  });

  it('reports unreadable input by argument position without partial output', async () => {
    const missing = await run(tail, fixture('CANARY-missing.json'));
    expect(missing).toMatchObject({
      code: 1,
      stdout: '',
      stderr: 'cpu-summary: cannot read input file 2 (ENOENT)\n',
    });
    const directory = await run(fixture('.'));
    expect(directory).toMatchObject({
      code: 1,
      stdout: '',
      stderr: 'cpu-summary: cannot read input file 1 (EISDIR)\n',
    });
  });

  it('prints usage and depends only on Node built-ins', async () => {
    expect(await summarize('--help')).toContain(`Usage: node ${script}`);
    expect(await summarize('-h')).toBe(await summarize('--help'));
    const source = await readFile(join(repoRoot, script), 'utf8');
    const imports = [...source.matchAll(/^import .* from ['"]([^'"]+)['"]/gm)];
    expect(imports.map((match) => match[1])).toEqual(['node:fs', 'node:util']);
  });

  it('runs the documented example and uses its exact table header', async () => {
    const docs = await readFile(join(repoRoot, 'docs/CLOUDFLARE_WORKERS.md'), 'utf8');
    expect(docs).toContain(`node ${script} ${tail}\n`);
    expect(docs).toContain(header);
    expect(await summarize(tail)).toContain(header);
  });
});
