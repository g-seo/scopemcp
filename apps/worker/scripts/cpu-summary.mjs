#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const FREE_PLAN_CPU_LIMIT_MS = 10;
const ROUTES = new Map([
  ['/api/setup', 'Setup'],
  ['/api/auth/notion/callback', 'Notion sign-in callback'],
  ['/token', 'OAuth token (unlabeled)'],
  ['/mcp', 'MCP (unlabeled)'],
]);
const LABELS = new Map([
  ['setup', { display: 'Setup', path: '/api/setup' }],
  ['notion-callback', { display: 'Notion sign-in callback', path: '/api/auth/notion/callback' }],
  ['token-issue', { display: 'OAuth token issue', path: '/token' }],
  ['token-refresh', { display: 'OAuth refresh', path: '/token' }],
  ['tools/list', { display: '`tools/list`', path: '/mcp' }],
  ['notion_search', { display: '`notion_search`', path: '/mcp' }],
  ['notion_fetch', { display: '`notion_fetch`', path: '/mcp' }],
]);
const LABEL_ORDER = [
  ...new Set([...Array.from(LABELS.values(), (label) => label.display), ...ROUTES.values()]),
];
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const TARGETS = ['Durable Object', 'Forwarding Worker', 'Unknown target'];
const USAGE = `Usage: node apps/worker/scripts/cpu-summary.mjs [--label <name>] [--route <path>] [--since <time>] [--until <time>] <file>...

Summarize Wrangler tail logs and Cloudflare Observability JSON exports.
  --label  ${[...LABELS.keys()].join(', ')}
  --route  ${[...ROUTES.keys()].join(', ')}
  --since  Inclusive start (ISO 8601 or epoch milliseconds).
  --until  Inclusive end (ISO 8601 or epoch milliseconds).
  -h, --help  Show usage.
`;

function timestamp(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : NaN;
  if (typeof value !== 'string') return NaN;
  if (/^-?\d+$/.test(value)) return timestamp(Number(value));
  return /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) ? Date.parse(value) : NaN;
}

function readArguments() {
  let args;
  try {
    args = parseArgs({
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        label: { type: 'string' },
        route: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
      },
    });
  } catch {
    return { error: 'unknown option or missing option value' };
  }
  const { values, positionals: files } = args;
  if (values.help) return { help: true };
  if (!files.length) return { error: 'provide at least one input file' };
  if (values.label !== undefined && !LABELS.has(values.label)) return { error: 'unknown label' };
  if (values.route !== undefined && !ROUTES.has(values.route)) return { error: 'unknown route' };
  const since = values.since === undefined ? -Infinity : timestamp(values.since);
  const until = values.until === undefined ? Infinity : timestamp(values.until);
  if (Number.isNaN(since) || Number.isNaN(until)) return { error: 'invalid time bound' };
  if (since > until) return { error: 'start time is later than end time' };
  return { files, label: LABELS.get(values.label), route: values.route, since, until };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRecords(input, accept) {
  if (!input.trim()) return 0;
  let malformed = 0;

  function acceptRecord(record) {
    if (isObject(record)) accept(record);
    else malformed++;
  }

  function parse(text) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return false;
    }
    const records = [
      value,
      value?.events,
      value?.data,
      value?.result?.events?.events,
      value?.result?.events,
    ].find(Array.isArray);
    if (records) {
      for (const record of records) acceptRecord(record);
    } else {
      acceptRecord(value);
    }
    return true;
  }

  if (parse(input)) return malformed;

  // Wrangler also writes consecutive indented objects with no enclosing array.
  let buffer = [];
  for (const line of input.split(/\r?\n/)) {
    if (line.startsWith('{') || line.startsWith('[')) {
      if (buffer.length) malformed++;
      buffer = parse(line) ? [] : [line];
    } else if (buffer.length) {
      buffer.push(line);
      const end = line.trimEnd();
      if (buffer.length > 10_000) {
        malformed++;
        buffer = [];
      } else if (end === '}' || end === ']') {
        if (!parse(buffer.join('\n'))) malformed++;
        buffer = [];
      }
    } else if (line.trim() && !parse(line)) {
      malformed++;
    }
  }
  return malformed + Number(buffer.length > 0);
}

function requestPath(request) {
  if (typeof request.url === 'string') {
    try {
      return new URL(request.url).pathname;
    } catch {
      // Fall back to an explicitly exported path.
    }
  }
  if (typeof request.path === 'string' && request.path.startsWith('/')) {
    return request.path.split('?', 1)[0];
  }
}

function invocationTarget(record, workers) {
  const executionModel = record.executionModel ?? workers?.executionModel;
  const entrypoint = record.entrypoint ?? workers?.entrypoint;
  if (executionModel === 'durableObject' || entrypoint === 'ScopeMcpDurableObject')
    return TARGETS[0];
  if (executionModel === 'stateless' || (typeof entrypoint === 'string' && entrypoint)) {
    return TARGETS[1];
  }
  return TARGETS[2];
}

function collect(files, options) {
  const counts = {
    parsed: 0,
    malformed: 0,
    summarized: 0,
    unmatched: 0,
    filtered: 0,
    nonRequest: 0,
  };
  const targets = new Map(TARGETS.map((target) => [target, { total: 0, cpu: 0 }]));
  const groups = new Map();
  const filterTime = options.since !== -Infinity || options.until !== Infinity;

  function accept(record) {
    counts.parsed++;
    const workers = record.$workers;
    const request = record.event?.request ?? workers?.event?.request;
    if (!isObject(request)) {
      counts.nonRequest++;
      return;
    }

    const cpu = [record.cpuTime, record.cpuTimeMs, workers?.cpuTimeMs, workers?.cpuTime].find(
      (value) => Number.isFinite(value) && value >= 0,
    );
    const target = invocationTarget(record, workers);
    const totals = targets.get(target);
    totals.total++;
    if (cpu !== undefined) totals.cpu++;

    const path = requestPath(request);
    if (!ROUTES.has(path)) {
      counts.unmatched++;
      return;
    }
    const time = filterTime
      ? timestamp(record.eventTimestamp ?? record.timestamp ?? record.$metadata?.startTime)
      : 0;
    if (
      (options.route && path !== options.route) ||
      (options.label && path !== options.label.path) ||
      (filterTime && !(time >= options.since && time <= options.until))
    ) {
      counts.filtered++;
      return;
    }

    counts.summarized++;
    const annotation = LABELS.get(record.scopemcpLabel);
    const label =
      options.label?.display ?? (annotation?.path === path ? annotation.display : ROUTES.get(path));
    const rawMethod = typeof request.method === 'string' ? request.method.toUpperCase() : '';
    const method = METHODS.has(rawMethod) ? rawMethod : 'OTHER';
    const key = JSON.stringify([label, method, path, target]);
    if (!groups.has(key)) {
      groups.set(key, {
        label,
        method,
        path,
        target,
        values: [],
        missing: 0,
        limitErrors: 0,
        nonSuccess: 0,
      });
    }
    const group = groups.get(key);
    if (cpu === undefined) group.missing++;
    else group.values.push(cpu);
    if ((record.outcome ?? workers?.outcome) === 'exceededCpu') group.limitErrors++;
    const status = record.event?.response?.status ?? workers?.event?.response?.status;
    if (typeof status === 'number' && (status < 200 || status >= 400)) group.nonSuccess++;
  }

  for (const file of files) counts.malformed += parseRecords(file, accept);
  return { counts, targets, groups };
}

function formatMs(value) {
  return value === undefined ? 'n/a' : String(Number(value.toFixed(2)));
}

function stats(values) {
  const sorted = values.sort((a, b) => a - b);
  const samples = sorted.length;
  const middle = Math.floor(samples / 2);
  const lower = sorted[middle - 1];
  const upper = sorted[middle];
  const median = samples && samples % 2 === 0 ? lower + (upper - lower) / 2 : upper;
  return {
    samples,
    p50: formatMs(median),
    p99: formatMs(sorted[Math.ceil(0.99 * samples) - 1]),
    max: formatMs(sorted.at(-1)),
    overLimit: sorted.filter((value) => value > FREE_PLAN_CPU_LIMIT_MS).length,
  };
}

function render({ counts, targets, groups }) {
  const lines = [
    `Records: ${counts.parsed} parsed, ${counts.malformed} malformed skipped`,
    `Request events: ${counts.summarized} summarized, ${counts.unmatched} unrecognized route, ${counts.filtered} outside filter, ${counts.nonRequest} non-request`,
  ];
  for (const [target, { total, cpu }] of targets) {
    if (target === 'Unknown target' && !total) continue;
    const name = target === 'Unknown target' ? 'Unknown-target' : target;
    lines.push(`${name} invocations: ${total} (CPU reported: ${cpu})`);
  }

  const rows = [...groups.values()]
    .sort(
      (a, b) =>
        LABEL_ORDER.indexOf(a.label) - LABEL_ORDER.indexOf(b.label) ||
        TARGETS.indexOf(a.target) - TARGETS.indexOf(b.target) ||
        a.method.localeCompare(b.method),
    )
    .map(({ values, ...row }) => ({
      ...row,
      ...stats(values),
      method: `${row.method} \`${row.path}\``,
    }));
  const breaches = rows.filter((row) => row.overLimit || row.limitErrors);
  lines.push(
    `Free-plan CPU limit: ${FREE_PLAN_CPU_LIMIT_MS} ms per invocation. Rows over the limit: ${breaches.length}`,
  );
  for (const row of breaches) {
    const errors = row.limitErrors ? `, ${row.limitErrors} CPU limit errors` : '';
    const max = row.samples ? `${row.max} ms` : row.max;
    lines.push(
      `- ${row.label} | ${row.method} | ${row.target}: ${row.overLimit} of ${row.samples} samples over ${FREE_PLAN_CPU_LIMIT_MS} ms (max ${max})${errors}`,
    );
  }

  lines.push(
    '',
    '| Route | Method | Samples | CPU p50 (ms) | CPU p99 (ms) | Notes |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const row of rows) {
    const notes = [row.target, `missing CPU: ${row.missing}`];
    if (row.overLimit) notes.push(`over ${FREE_PLAN_CPU_LIMIT_MS} ms: ${row.overLimit}`);
    if (row.limitErrors) notes.push(`CPU limit errors: ${row.limitErrors}`);
    if (row.nonSuccess) notes.push(`non-2xx/3xx: ${row.nonSuccess}`);
    lines.push(
      `| ${row.label} | ${row.method} | ${row.samples} | ${row.p50} | ${row.p99} | ${notes.join('; ')} |`,
    );
  }
  if (!rows.length) lines.push('', 'No matching request events.');
  return `${lines.join('\n')}\n`;
}

function main() {
  const options = readArguments();
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (options.error) {
    process.stderr.write(
      `cpu-summary: invalid arguments: ${options.error}\nRun with --help for usage.\n`,
    );
    process.exitCode = 2;
    return;
  }
  const files = [];
  for (const [index, path] of options.files.entries()) {
    try {
      files.push(readFileSync(path, 'utf8'));
    } catch (error) {
      const code = error.code ?? 'UNKNOWN';
      process.stderr.write(`cpu-summary: cannot read input file ${index + 1} (${code})\n`);
      process.exitCode = 1;
      return;
    }
  }
  process.stdout.write(render(collect(files, options)));
}

main();
