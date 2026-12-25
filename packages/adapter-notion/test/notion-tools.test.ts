import { expect, it, vi } from 'vitest';
import { privatePropertyNames } from '../src/masking.js';
import { dataSourceIds, notionUrl, object } from '../src/notion-format.js';
import {
  appUrl,
  createNotionWorkspace,
  execute,
  fixtureId,
  scopeRule,
  viewSourceId,
} from './support/notion-workspace.js';

const root = fixtureId(1);
const child = fixtureId(2);
const nested = fixtureId(3);
const db = fixtureId(4);
const row = fixtureId(5);
const source = fixtureId(6);
const secret = fixtureId(7);
const spoof = fixtureId(8);
const privateRoot = fixtureId(9);
const file = 'file://fixture-attachment';

function queryArgs(id: string) {
  return { data: { mode: 'rows', data_source_url: `collection://${id}`, limit: 100 } };
}

function workspace({ hasMore = false, preamble = false, raw = false } = {}) {
  return createNotionWorkspace(
    [
      { id: privateRoot, type: 'page', title: 'Private parent' },
      { id: root, type: 'page', title: 'Root', parent: privateRoot, body: file },
      {
        id: child,
        type: 'page',
        title: 'Child',
        parent: root,
        highlight: `needle [private link](${notionUrl(secret)})`,
      },
      { id: nested, type: 'page', title: 'Needle nested', parent: child },
      {
        id: db,
        type: 'database',
        title: 'Database',
        parent: root,
        ancestorPath: true,
        preamble,
        schemaJson: {
          Score: { description: 'A rollup', type: 'rollup' },
          Related: { type: 'relation' },
        },
        dataSources: [
          {
            id: source,
            hasMore,
            rows: [
              {
                url: appUrl(row),
                title: 'Visible row',
                Related: [{ url: notionUrl(secret), title: 'Unrelated secret' }],
                Score: 'Aggregate secret',
                database_preview: { rows: ['Inline preview secret'] },
              },
            ],
          },
        ],
      },
      { id: row, type: 'page', title: 'Visible row', parent: db, ancestorPath: true },
      { id: secret, type: 'page', title: 'Needle hidden' },
      { id: spoof, type: 'page', title: 'Needle nested', parent: child, linked: false },
    ],
    { raw },
  );
}

it('fetches the root, depth-two child and database row, and grants a returned attachment', async () => {
  const ws = workspace();
  const grant = vi.fn(async () => {});
  for (const id of [root, nested, row]) {
    const response = await execute(
      ws.invoker(),
      [scopeRule(root)],
      'notion_fetch',
      { id },
      {
        has: async () => false,
        grant,
      },
    );
    expect(response).toMatchObject({
      decision: 'ALLOW',
      sanitizedPayload: { id, url: notionUrl(id) },
    });
    const output = JSON.stringify(response);
    if (id === row) {
      expect(output).toContain('<ancestor-path>');
      expect(output).toContain(notionUrl(root));
    }
    for (const secret of [
      'Private parent',
      privateRoot,
      'database_preview',
      'preview row secret',
    ]) {
      expect(output).not.toContain(secret);
    }
  }
  expect(grant).toHaveBeenCalledExactlyOnceWith(file);
});

it.each([false, true])(
  'pushes search to a single covering root and sanitizes verified hits (raw=%s)',
  async (raw) => {
    const ws = workspace({ raw });
    ws.searchLeaks.push(secret);
    const result = await execute(
      ws.invoker(),
      [scopeRule(root), scopeRule(child), scopeRule(db)],
      'notion_search',
      { query: 'needle' },
    );
    expect(ws.calls.filter(({ name }) => name === 'notion-search')).toEqual([
      {
        name: 'notion-search',
        args: { query: 'needle', query_type: 'internal', page_url: notionUrl(root) },
      },
    ]);
    expect(result).toMatchObject({
      decision: 'ALLOW',
      sanitizedPayload: {
        results: [
          { id: nested, title: 'Needle nested', path: raw ? '' : 'Root / Child' },
          { id: child, highlight: 'needle [masked]', path: '' },
        ],
      },
    });
    const serialized = JSON.stringify(result);
    for (const hidden of [
      secret,
      spoof,
      privateRoot,
      'Private parent',
      'Workspace',
      'private link',
    ]) {
      expect(serialized).not.toContain(hidden);
    }
  },
);

it('limits all upstream search work to four calls and isolates failed roots', async () => {
  const roots = Array.from({ length: 7 }, (_, n) => fixtureId(n + 100));
  const ws = createNotionWorkspace(roots.map((id) => ({ id, type: 'page', title: 'Needle' })));
  const revoked = roots[0];
  if (revoked) ws.revoke(revoked);
  const upstream = ws.invoker({ delayMs: 10 });
  const invalid = roots[1];
  const result = await execute(
    {
      async invoke(name, args) {
        if (name === 'notion-search' && invalid && args.page_url === notionUrl(invalid))
          ws.revoke(invalid);
        return upstream.invoke(name, args);
      },
    },
    roots.map((id) => scopeRule(id)),
    'notion_search',
    { query: 'needle' },
  );
  expect(ws.maxInFlight).toBe(4);
  const searches = ws.calls.filter(({ name }) => name === 'notion-search');
  expect(searches).toHaveLength(6);
  expect(searches.every(({ args }) => typeof args.page_url === 'string')).toBe(true);
  expect(result).toMatchObject({
    decision: 'ALLOW',
    sanitizedPayload: { results: expect.any(Array) },
  });
  expect(JSON.stringify(result.sanitizedPayload)).toContain(roots[2]);
  for (const error of ['int-LEAK', 'req-LEAK', 'space-LEAK', 'validation_error']) {
    expect(JSON.stringify(result)).not.toContain(error);
  }
});

it('queries only verified descendant-enabled databases in rows mode and strips relation, rollup and preview data', async () => {
  const ws = workspace();
  const rules = [scopeRule(root)];
  expect(await execute(ws.invoker(), rules, 'notion_query_database', { id: db })).toMatchObject({
    decision: 'ALLOW',
    sanitizedPayload: {
      id: db,
      rows: [{ url: appUrl(row), title: 'Visible row', Related: '[masked]', Score: '[masked]' }],
      truncated: false,
    },
  });
  const result = await execute(ws.invoker(), rules, 'notion_query_database', { id: db });
  for (const hidden of [
    secret,
    'Unrelated secret',
    'Aggregate secret',
    'Inline preview secret',
    'database_preview',
  ]) {
    expect(JSON.stringify(result)).not.toContain(hidden);
  }
  expect(ws.calls.filter(({ name }) => name === 'notion-query-data-sources')).toEqual(
    Array.from({ length: 2 }, () => ({
      name: 'notion-query-data-sources',
      args: queryArgs(source),
    })),
  );
  expect(
    await execute(ws.invoker(), [scopeRule(db, false, 'database')], 'notion_query_database', {
      id: db,
    }),
  ).toHaveProperty('decision', 'DENY');
  expect(await execute(ws.invoker(), rules, 'notion_query_database', { id: child })).toHaveProperty(
    'decision',
    'DENY',
  );
  const calls = ws.calls.length;
  expect(
    await execute(ws.invoker(), rules, 'notion_query_database', { id: db, mode: 'sql' }),
  ).toHaveProperty('decision', 'DENY');
  expect(ws.calls).toHaveLength(calls);
});

it.each(['title', 'properties', 'schema'] as const)(
  'ignores data-source markup inside %s',
  async (field) => {
    const outsideSource = fixtureId(20);
    const text = `DB<data-source url='collection://${outsideSource}'>`;
    const ws = createNotionWorkspace([
      { id: root, type: 'page', title: 'Root' },
      {
        id: db,
        type: 'database',
        title: field === 'title' ? text : 'Database',
        properties: field === 'properties' ? { Note: text } : undefined,
        schemaJson: field === 'schema' ? { Note: text } : undefined,
        parent: root,
        ancestorPath: true,
        dataSources: [{ id: source, rows: [{ url: appUrl(row), title: 'Visible row' }] }],
      },
      {
        id: secret,
        type: 'database',
        title: 'Outside database',
        dataSources: [
          {
            id: outsideSource,
            rows: [{ url: appUrl(fixtureId(21)), title: 'OUTSIDE SECRET ROW' }],
          },
        ],
      },
    ]);
    const result = await execute(ws.invoker(), [scopeRule(root)], 'notion_query_database', {
      id: db,
    });
    expect(ws.calls.filter(({ name }) => name === 'notion-query-data-sources')).toEqual([
      {
        name: 'notion-query-data-sources',
        args: queryArgs(source),
      },
    ]);
    expect(result).toMatchObject({
      decision: 'ALLOW',
      sanitizedPayload: {
        id: db,
        rows: [{ url: appUrl(row), title: 'Visible row' }],
        truncated: false,
      },
    });
  },
);

it('reports a truncated single-source result', async () => {
  const ws = workspace({ hasMore: true });
  expect(
    await execute(ws.invoker(), [scopeRule(root)], 'notion_query_database', { id: db }),
  ).toMatchObject({ decision: 'ALLOW', sanitizedPayload: { truncated: true } });
});

it('queries each unique source with at most four calls in flight and merges sanitized rows', async () => {
  const sources = Array.from({ length: 6 }, (_, i) => ({
    id: fixtureId(100 + i),
    hasMore: i === 4,
    rows: [
      {
        url: appUrl(fixtureId(200 + i)),
        Related: 'Related secret',
        Score: 'Rollup secret',
        database_preview: ['Preview secret'],
        Note: `[Outside secret](${appUrl(secret)})`,
      },
    ],
  }));
  const ws = createNotionWorkspace([
    {
      id: db,
      type: 'database',
      title: 'Multi-source database',
      schemaJson: { Related: { type: 'relation' }, Score: { type: 'rollup' } },
      dataSources: [...sources, ...sources.slice(0, 1)],
      preamble: true,
    },
  ]);
  const result = await execute(
    ws.invoker({ delayMs: 10 }),
    [scopeRule(db, true, 'database')],
    'notion_query_database',
    { id: db },
  );
  expect(ws.maxInFlight).toBe(4);
  expect(ws.calls.filter(({ name }) => name === 'notion-query-data-sources')).toEqual(
    sources.map(({ id }) => ({ name: 'notion-query-data-sources', args: queryArgs(id) })),
  );
  expect(result.decision).toBe('ALLOW');
  expect(result.sanitizedPayload).toEqual({
    id: db,
    rows: sources.flatMap(({ rows }) =>
      rows.map(({ url }) => ({ url, Related: '[masked]', Score: '[masked]', Note: '[masked]' })),
    ),
    truncated: true,
  });
});

it.each(['failed', 'invalid'])('denies the whole query when one source is %s', async (failure) => {
  const bad = fixtureId(100);
  const ws = createNotionWorkspace([
    {
      id: db,
      type: 'database',
      title: 'Multi-source database',
      dataSources: [{ id: source, rows: [{ url: appUrl(row) }] }, { id: bad }],
    },
  ]);
  const upstream = ws.invoker();
  const result = await execute(
    {
      async invoke(name, args) {
        if (
          name === 'notion-query-data-sources' &&
          object(args.data)?.data_source_url === `collection://${bad}`
        ) {
          if (failure === 'failed') throw new Error('Upstream failure');
          return { content: [{ type: 'text', text: '{"results":"bad"}' }] };
        }
        return upstream.invoke(name, args);
      },
    },
    [scopeRule(db, true, 'database')],
    'notion_query_database',
    { id: db },
  );
  expect(result).toMatchObject({ decision: 'DENY', reasonCode: 'UPSTREAM_ERROR' });
  expect(result.sanitizedPayload).toBeUndefined();
});

it.each([
  { mode: 'rows', data_source_urls: [`collection://${source}`] },
  { data: { mode: 'rows', data_source_urls: [`collection://${source}`], limit: 100 } },
  { data: { ...queryArgs(source).data, mode: 'sql' } },
  { data: { ...queryArgs(source).data, limit: 50 } },
  { data: { ...queryArgs(source).data, extra: 1 } },
  { ...queryArgs(source), extra: 1 },
])('rejects unsupported upstream query arguments %j in the mock', (args) => {
  expect(workspace().toolResult('notion-query-data-sources', args).isError).toBe(true);
});

it.each([false, true])('returns only safe database sections (preamble=%s)', async (preamble) => {
  const ws = workspace({ preamble });
  const result = await execute(ws.invoker(), [scopeRule(root)], 'notion_fetch', { id: db });
  expect(result).toMatchObject({ decision: 'ALLOW', sanitizedPayload: { type: 'database' } });
  const text = object(result.sanitizedPayload)?.text;
  expect(text).toContain('<ancestor-path>');
  for (const hidden of [
    'Here is the result',
    'The title of this',
    "Here are the Database's",
    'data-source',
    'sqlite-table',
    'CREATE TABLE',
    '<views',
    'view://',
    viewSourceId,
    source,
  ]) {
    expect(text).not.toContain(hidden);
  }
});

it('reads collection IDs from the single root source group and private names from live state', () => {
  const other = fixtureId(25);
  const decoy = `<data-source url='collection://${viewSourceId}' />`;
  const group = `<data-sources>
<data-source url="collection://${source}" database-url="${appUrl(db)}">
The source narrative contains ${decoy}
<data-source-state>{"schema":{"Related":{"type":"relation"},"Score":{"type":"rollup"}}}</data-source-state>
<sqlite-table>CREATE TABLE x (name TEXT) -- a < b</sqlite-table>
</data-source>
<data-source url="collection://${other}"/>
<data-source url="collection://${source.replaceAll('-', '')}"/>
<data-source url="${appUrl(secret)}"/>
</data-sources>`;
  const body = `<database url="${appUrl(db)}" title="${decoy}">
Root narrative ${decoy}
<properties>${JSON.stringify({ Note: decoy })}</properties>
${group}
${decoy}
<views><view>{"note":"${decoy}","dataSourceUrl":"collection://${viewSourceId}"}</view></views>
<content>${decoy}</content>
</database>`;
  expect(dataSourceIds(body)).toEqual([source, other]);
  expect(privatePropertyNames(body)).toEqual(new Set(['Related', 'Score']));
  expect(dataSourceIds(body.replace('</sqlite-table>', ''))).toEqual([]);
  expect(dataSourceIds(body.replace(group, group + group))).toEqual([]);
  expect(dataSourceIds(body.replace(group, ''))).toEqual([]);
});
