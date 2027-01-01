import { describe, expect, it, vi } from 'vitest';
import { notionAdapter } from '../src/index.js';
import {
  appUrl,
  createNotionWorkspace,
  fetchPreamble,
  fixtureId,
} from './support/notion-workspace.js';

const ROOT = '01234567-89ab-cdef-0123-456789abcdef';
const PAGE = '11111111-1111-1111-1111-111111111111';
const DATABASE = '22222222-2222-2222-2222-222222222222';
const MENTION = '33333333-3333-3333-3333-333333333333';
const rootUrl = `https://www.notion.so/Root-${ROOT.replaceAll('-', '')}`;
const pageUrl = `https://www.notion.so/Child-${PAGE.replaceAll('-', '')}`;
const databaseUrl = `https://www.notion.so/${DATABASE.replaceAll('-', '')}`;

function upstream(type = 'page') {
  return {
    invoke: vi.fn().mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            metadata: { type },
            title: ' Root ',
            url: rootUrl,
            text: `<page url="${rootUrl}"><properties><page url="${databaseUrl}">Ignored</page></properties>
      <content>
        <page url="${pageUrl}"><b>Child A</b></page>
        <database url="{{${databaseUrl}}}" inline="false">Tasks</database>
        <mention-page url="https://www.notion.so/${MENTION}"/>
        <page url="${pageUrl}"/>
        <page url="${rootUrl}"/>
      </content></page>`,
          }),
        },
      ],
    }),
  };
}

describe('Notion scope browsing', () => {
  it.each([rootUrl, ROOT.toUpperCase(), ROOT.replaceAll('-', ''), `${rootUrl}?v=${MENTION}`])(
    'fetches and normalizes a root and its direct linked children from %s',
    async (url) => {
      const mock = upstream();
      expect(await notionAdapter.browseScope(mock, { url })).toEqual({
        root: { resourceId: ROOT, resourceType: 'page', title: 'Root', hasChildren: true },
        children: [
          { resourceId: PAGE, resourceType: 'page', title: 'Child A', hasChildren: true },
          { resourceId: DATABASE, resourceType: 'database', title: 'Tasks', hasChildren: true },
        ],
      });
      expect(mock.invoke).toHaveBeenCalledExactlyOnceWith('notion-fetch', { id: ROOT });
    },
  );

  it('uses the metadata type and falls back to the root tag for raw bodies', async () => {
    const mock = upstream('database');
    const database = await notionAdapter.browseScope(mock, { url: ROOT });
    expect(database.root.resourceType).toBe('database');
    mock.invoke.mockResolvedValueOnce({
      content: [{ type: 'text', text: '<folder><content></content></folder>' }],
    });
    expect(await notionAdapter.browseScope(mock, { url: ROOT })).toEqual({
      root: { resourceId: ROOT, resourceType: 'folder', title: '', hasChildren: false },
      children: [],
    });
  });

  it.each([
    { url: `https://evil.example/${ROOT}` },
    { url: `https://www.notion.so/?v=${ROOT}` },
    { url: 'not-an-id' },
    {},
  ])('rejects invalid input %j without fetching', async (input) => {
    const mock = upstream();
    await expect(notionAdapter.browseScope(mock, input)).rejects.toThrow('INVALID_SCOPE_INPUT');
    expect(mock.invoke).not.toHaveBeenCalled();
  });

  it('rejects a result without text content', async () => {
    const mock = { invoke: vi.fn().mockResolvedValue({ content: [{ type: 'image' }] }) };
    await expect(notionAdapter.browseScope(mock, { url: ROOT })).rejects.toThrow();
  });
});

it('reads the document content block after the whole quoted header', async () => {
  const mock = upstream();
  mock.invoke.mockResolvedValueOnce({
    content: [
      {
        type: 'text',
        text: `<page url="${rootUrl}" title="Title <content><page url='${databaseUrl}'>Text</page></content>">
        <content><page url="${pageUrl}">Actual child</page></content>
      </page>`,
      },
    ],
  });
  const result = await notionAdapter.browseScope(mock, { url: ROOT });
  expect(result.children.map(({ resourceId }) => resourceId)).toEqual([PAGE]);
});

it.each([false, true])('browses a live page with an anchored preamble (raw=%s)', async (raw) => {
  const ws = createNotionWorkspace(
    [
      { id: ROOT, type: 'page', title: 'Root', icon: '{"type":"emoji","emoji":"📋"}' },
      { id: PAGE, type: 'page', title: 'Child A', parent: ROOT },
      { id: DATABASE, type: 'database', title: 'Tasks', parent: ROOT },
    ],
    { raw },
  );
  expect(await notionAdapter.browseScope(ws.invoker(), { url: `${appUrl(ROOT)}?pvs=204` })).toEqual(
    {
      root: { resourceId: ROOT, resourceType: 'page', title: raw ? '' : 'Root', hasChildren: true },
      children: [
        { resourceId: PAGE, resourceType: 'page', title: 'Child A', hasChildren: true },
        { resourceId: DATABASE, resourceType: 'database', title: 'Tasks', hasChildren: true },
      ],
    },
  );
});

it('browses a raw live database with narrative and metadata', async () => {
  const ws = createNotionWorkspace(
    [
      {
        id: DATABASE,
        type: 'database',
        title: 'Tasks',
        dataSources: [{ id: fixtureId(10) }],
      },
    ],
    { raw: true },
  );
  expect(await notionAdapter.browseScope(ws.invoker(), { url: appUrl(DATABASE) })).toEqual({
    root: { resourceId: DATABASE, resourceType: 'database', title: '', hasChildren: false },
    children: [],
  });
});

it('rejects an anchored preamble for a different document ID', async () => {
  const mock = upstream();
  mock.invoke.mockResolvedValueOnce({
    content: [
      {
        type: 'text',
        text: `${fetchPreamble('Page', PAGE)}<page url="${appUrl(ROOT)}"/>`,
      },
    ],
  });
  await expect(notionAdapter.browseScope(mock, { url: ROOT })).rejects.toThrow(
    'NOTION_SCOPE_UNAVAILABLE',
  );
});

it('searches workspace titles and projects only deduplicated scope nodes', async () => {
  const ws = createNotionWorkspace([
    { id: ROOT, type: 'page', title: 'Workspace' },
    {
      id: PAGE,
      type: 'page',
      title: ` Report\n${'x'.repeat(250)}`,
      parent: ROOT,
      highlight: 'Private highlight',
    },
    { id: DATABASE, type: 'database', title: 'Report archive', body: 'Private body' },
    { id: MENTION, type: 'page', title: 'Unrelated', highlight: 'Report private match' },
  ]);
  const upstream = ws.invoker();
  expect(await notionAdapter.searchScope(upstream, { query: ' Report ' })).toEqual({
    results: [
      {
        resourceId: PAGE,
        resourceType: 'page',
        title: `Report ${'x'.repeat(193)}`,
        hasChildren: true,
      },
      {
        resourceId: DATABASE,
        resourceType: 'database',
        title: 'Report archive',
        hasChildren: true,
      },
    ],
  });
  expect(ws.calls).toEqual([
    { name: 'notion-search', args: { query: 'Report', query_type: 'internal' } },
  ]);
  await expect(notionAdapter.searchScope(upstream, { query: ' ' })).rejects.toThrow(
    'INVALID_SCOPE_INPUT',
  );
  expect(ws.calls).toHaveLength(1);
});

it('drops conflicting and unsupported Notion search entries and caps the results', async () => {
  const hit = { id: PAGE, url: pageUrl, type: 'page', title: 'Match', path: 'Private path' };
  const entries = [
    { ...hit, url: databaseUrl },
    { ...hit, type: 'folder' },
    hit,
    hit,
    ...Array.from({ length: 25 }, (_, i) => ({ ...hit, url: undefined, id: fixtureId(i + 50) })),
  ];
  const mock = {
    invoke: vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ results: entries }) }],
    }),
  };
  const { results } = await notionAdapter.searchScope(mock, { query: 'Match' });
  expect(results).toHaveLength(20);
  expect(results[0]).toEqual({
    resourceId: PAGE,
    resourceType: 'page',
    title: 'Match',
    hasChildren: true,
  });
  expect(results[1]?.resourceId).toBe(fixtureId(50));
  expect(JSON.stringify(results)).not.toContain('Private path');
});
