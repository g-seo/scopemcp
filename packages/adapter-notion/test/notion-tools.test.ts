import { expect, it, vi } from 'vitest';
import { notionUrl } from '../src/notion-format.js';
import {
  createNotionWorkspace,
  execute,
  fixtureId,
  scopeRule,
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

function workspace() {
  return createNotionWorkspace([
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
      dataSourceId: source,
      schemaJson: {
        Score: { description: 'A rollup', type: 'rollup' },
        Related: { type: 'relation' },
      },
      rows: [
        {
          url: notionUrl(row),
          title: 'Visible row',
          Related: [{ url: notionUrl(secret), title: 'Unrelated secret' }],
          Score: 'Aggregate secret',
          database_preview: { rows: ['Inline preview secret'] },
        },
      ],
    },
    { id: row, type: 'page', title: 'Visible row', parent: db, ancestorPath: true },
    { id: secret, type: 'page', title: 'Needle hidden' },
    { id: spoof, type: 'page', title: 'Needle nested', parent: child, linked: false },
  ]);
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

it('pushes search to a single covering root, proves hits, masks highlights and paths, and ranks titles first', async () => {
  const ws = workspace();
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
        { id: nested, title: 'Needle nested', path: 'Root / Child' },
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
});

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
      rows: [{ url: notionUrl(row), title: 'Visible row', Related: '[masked]', Score: '[masked]' }],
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
      args: { mode: 'rows', data_source_urls: [`collection://${source}`] },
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
        dataSourceId: source,
        rows: [{ url: notionUrl(row), title: 'Visible row' }],
      },
      {
        id: secret,
        type: 'database',
        title: 'Outside database',
        dataSourceId: outsideSource,
        rows: [{ url: notionUrl(fixtureId(21)), title: 'OUTSIDE SECRET ROW' }],
      },
    ]);
    const result = await execute(ws.invoker(), [scopeRule(root)], 'notion_query_database', {
      id: db,
    });
    expect(ws.calls.filter(({ name }) => name === 'notion-query-data-sources')).toEqual([
      {
        name: 'notion-query-data-sources',
        args: { mode: 'rows', data_source_urls: [`collection://${source}`] },
      },
    ]);
    expect(result).toMatchObject({
      decision: 'ALLOW',
      sanitizedPayload: { id: db, rows: [{ url: notionUrl(row), title: 'Visible row' }] },
    });
  },
);
