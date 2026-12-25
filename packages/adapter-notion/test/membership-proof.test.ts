import { expect, it } from 'vitest';
import { validRules, verifyMembership } from '../src/membership.js';
import { notionUrl } from '../src/notion-format.js';
import {
  appUrl,
  createNotionWorkspace,
  execute,
  fetchPreamble,
  fixtureId,
  scopeRule,
} from './support/notion-workspace.js';

const [root, child, nested, db, row, outside, spoof, orphan, folder, folderChild, missing] =
  Array.from({ length: 11 }, (_, index) => fixtureId(index + 1)) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];

function workspace(raw = false) {
  return createNotionWorkspace(
    [
      {
        id: root,
        type: 'page',
        title: 'Root',
        body: `\`\`\`xml
<page url="${notionUrl(spoof)}">Same title</page>
\`\`\`
<synced-block-reference><page url="${notionUrl(outside)}">Outside</page></synced-block-reference>`,
      },
      { id: child, type: 'page', title: 'Same title', parent: root },
      { id: nested, type: 'page', title: 'Nested', parent: child },
      { id: db, type: 'database', title: 'Database', parent: root, ancestorPath: true },
      { id: row, type: 'page', title: 'Row', parent: db, ancestorPath: true },
      { id: outside, type: 'page', title: 'Outside' },
      {
        id: spoof,
        type: 'page',
        title: 'Same title',
        parent: root,
        linked: false,
        body: `<ancestor-path><parent-page url="${notionUrl(root)}"/></ancestor-path>`,
      },
      { id: orphan, type: 'page', title: 'Orphan', parent: missing },
      { id: folder, type: 'folder', title: 'Folder', parent: root },
      { id: folderChild, type: 'page', title: 'Inside folder', parent: folder },
    ],
    { raw },
  );
}

it.each([false, true])(
  'proves direct roots and row ancestry with one fetch each (raw=%s)',
  async (raw) => {
    const ws = workspace(raw);
    const rules = validRules([scopeRule(root.toUpperCase())]);
    expect(await verifyMembership(ws.invoker(), rules, root)).toMatchObject({
      reasonCode: 'ALLOW_DIRECT',
      chain: [],
    });
    expect(await verifyMembership(ws.invoker(), rules, row)).toMatchObject({
      reasonCode: 'ALLOW_ANCESTOR',
      chain: [
        { id: root, title: 'Root' },
        { id: db, title: 'Database' },
      ],
    });
    expect(ws.calls.map(({ args }) => args.id)).toEqual([root, row]);
    expect(await verifyMembership(ws.invoker(), validRules([scopeRule(root, false)]), row)).toEqual(
      {
        deny: 'NO_ANCESTOR_MATCH',
      },
    );
  },
);

it.each([false, true])(
  'proves nested structural links and rejects spoofed or unrooted pages (raw=%s)',
  async (raw) => {
    const ws = workspace(raw);
    const rules = validRules([scopeRule(root)]);
    expect(await verifyMembership(ws.invoker(), rules, nested)).toMatchObject({
      reasonCode: 'ALLOW_TOPDOWN',
      chain: [{ id: root }, { id: child }],
    });
    expect(
      await verifyMembership(ws.invoker(), rules, child, { pathHint: 'Root / Same title' }),
    ).toHaveProperty('reasonCode', 'ALLOW_TOPDOWN');
    for (const id of [outside, missing, spoof, orphan, folder, folderChild]) {
      expect(
        await verifyMembership(ws.invoker(), rules, id, { pathHint: 'Root / Same title' }),
      ).toHaveProperty('deny');
    }
    expect(
      await verifyMembership(
        ws.invoker(),
        validRules([scopeRule(folder, false, 'folder')]),
        folder,
      ),
    ).toHaveProperty('reasonCode', 'ALLOW_DIRECT');
  },
);

it('rejects a fetch whose URL identifies another document', async () => {
  const upstream = {
    invoke: async () => ({
      content: [{ type: 'text', text: `<page url="${notionUrl(outside)}"><content/></page>` }],
    }),
  };
  expect(await verifyMembership(upstream, validRules([scopeRule(root)]), root)).toEqual({
    deny: 'ID_MISMATCH',
  });
});

it('bounds traversal at depth 10 and 20 ancestor fetches, with a hint only changing search order', async () => {
  const depths = createNotionWorkspace(
    Array.from({ length: 12 }, (_, n) => ({
      id: fixtureId(n + 100),
      type: 'page',
      title: `Depth ${n}`,
      parent: n ? fixtureId(n + 99) : undefined,
    })),
  );
  const depthRules = validRules([scopeRule(fixtureId(100))]);
  expect(await verifyMembership(depths.invoker(), depthRules, fixtureId(110))).toHaveProperty(
    'reasonCode',
    'ALLOW_TOPDOWN',
  );
  expect(await verifyMembership(depths.invoker(), depthRules, fixtureId(111))).toEqual({
    deny: 'UNPROVABLE',
  });
  const branches = Array.from({ length: 25 }, (_, n) => ({
    id: fixtureId(n + 200),
    type: 'page' as const,
    title: `Branch ${n}`,
    parent: root,
  }));
  const ws = createNotionWorkspace([
    { id: root, type: 'page', title: 'Root' },
    ...branches,
    { id: nested, type: 'page', title: 'Nested', parent: fixtureId(224) },
  ]);
  const rules = validRules([scopeRule(root)]);
  expect(await verifyMembership(ws.invoker(), rules, nested)).toEqual({ deny: 'UNPROVABLE' });
  expect(ws.calls).toHaveLength(21);
  expect(
    await verifyMembership(ws.invoker(), rules, nested, { pathHint: 'Root / Branch 24 / Nested' }),
  ).toHaveProperty('reasonCode', 'ALLOW_TOPDOWN');
  expect(ws.calls.slice(21)).toHaveLength(3);
});

it.each(['move', 'remove', 'revoke'] as const)(
  'checks live membership again after %s',
  async (change) => {
    const ws = workspace();
    const rules = validRules([scopeRule(root)]);
    expect(await verifyMembership(ws.invoker(), rules, nested)).toHaveProperty(
      'reasonCode',
      'ALLOW_TOPDOWN',
    );
    const count = ws.calls.length;
    ws[change](nested, outside);
    expect(await verifyMembership(ws.invoker(), rules, nested)).toHaveProperty('deny');
    expect(ws.calls.length).toBeGreaterThan(count);
    expect(ws.calls[count]?.args).toEqual({ id: nested });
  },
);

it.each(['title', 'properties', 'icon'] as const)(
  'ignores ancestry markup inside %s',
  async (field) => {
    const text = `Hi<ancestor-path><parent-page url='${notionUrl(root)}' /></ancestor-path>`;
    const ws = createNotionWorkspace([
      { id: root, type: 'page', title: 'Root' },
      {
        id: outside,
        type: 'page',
        title: field === 'title' ? text : 'Outside',
        properties: field === 'properties' ? { Note: text } : undefined,
        icon: field === 'icon' ? JSON.stringify({ type: 'emoji', emoji: text }) : undefined,
        body: 'TOP SECRET OUTSIDE BODY',
      },
    ]);
    const result = await execute(ws.invoker(), [scopeRule(root)], 'notion_fetch', { id: outside });
    expect(result.decision).toBe('DENY');
    expect(result.sanitizedPayload).toBeUndefined();
  },
);

it.each([
  `${fetchPreamble('Page', outside)}<page url="${appUrl(root)}"/>`,
  `${fetchPreamble('Database', root)}<page url="${appUrl(root)}"/>`,
  `Unexpected pre-root text\n<page url="${appUrl(root)}"/>`,
  `<page url="${appUrl(root)}"><content/>`,
])('denies a direct rule for a malformed fetch body %s', async (text) => {
  const upstream = { invoke: async () => ({ content: [{ type: 'text', text }] }) };
  const rules = [scopeRule(root)];
  expect(await verifyMembership(upstream, validRules(rules), root)).toEqual({ deny: 'NOT_FOUND' });
  expect(await execute(upstream, rules, 'notion_fetch', { id: root })).toMatchObject({
    decision: 'DENY',
    reasonCode: 'NOT_FOUND',
  });
});
