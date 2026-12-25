import { expect, it } from 'vitest';
import { MASK, maskText } from '../src/masking.js';
import { notionUrl } from '../src/notion-format.js';
import {
  createNotionWorkspace,
  execute,
  fixtureId,
  scopeRule,
} from './support/notion-workspace.js';

const root = fixtureId(1);
const secret = fixtureId(2);
const hex = secret.replaceAll('-', '');
const child = fixtureId(3);
const db = fixtureId(4);
const allowed = new Set([root]);

it.each([
  secret,
  hex,
  `collection://${secret}`,
  `<mention-page url="{{${notionUrl(secret)}}}">Secret mention</mention-page>`,
  `<mention-user url="${secret}"/>`,
  `[Markdown secret](${notionUrl(secret)})`,
  `[Markdown [nested secret]](${notionUrl(secret)})`,
  `[Markdown secret](<https://notion.so/${hex}> "Secret label")`,
  `<a href='${notionUrl(secret)}'>HTML secret</a>`,
  `<a href=app.notion.com/p/${hex}>HTML secret</a>`,
  `https://notion.so/${hex}`,
  `notion.so/${hex}`,
  `www.notion.so/${hex}`,
  `app.notion.com/p/${hex}`,
  '<mention-user>A private name</mention-user>',
  '<synced-block-reference>\nA private block\n</synced-block-reference>',
])('masks the complete out-of-scope reference %s', (value) => {
  expect(maskText(value, allowed)).toBe(MASK);
});

it('keeps eligible references and ordinary non-Notion links', () => {
  const text = `${root} [Root](${notionUrl(root)}) <mention-date start="2026-12-25"/> [Example](https://example.com/path)`;
  expect(maskText(text, allowed)).toBe(text);
});

it('masks all out-of-scope fields before returning an exact-root row and denies its child', async () => {
  const ws = createNotionWorkspace([
    { id: secret, type: 'database', title: 'Secret ancestor' },
    {
      id: root,
      type: 'page',
      title: 'Allowed root',
      parent: secret,
      ancestorPath: true,
      properties: {
        Related: [{ url: notionUrl(secret), title: 'Relation title secret' }],
        Aggregate: 'Rollup secret',
      },
      schemaJson: { Related: { type: 'relation' }, Aggregate: { type: 'rollup' } },
      body: `Visible paragraph
<mention-page url="${notionUrl(secret)}">Mention secret</mention-page>
[Markdown secret](${notionUrl(secret)}) <a href="${notionUrl(secret)}">HTML secret</a>
app.notion.com/p/${hex}
<synced-block-reference url="${notionUrl(secret)}">
Multiline synced secret
</synced-block-reference>
<database_preview.rows>Tagged preview secret</database_preview.rows>`,
    },
    { id: child, type: 'page', title: 'Secret child', parent: root },
    { id: db, type: 'database', title: 'Secret database', parent: root, ancestorPath: true },
  ]);
  const rules = [scopeRule(root, false)];
  const response = await execute(ws.invoker(), rules, 'notion_fetch', { id: root });
  expect(response.decision).toBe('ALLOW');
  const output = JSON.stringify(response.sanitizedPayload);
  for (const value of [root, 'Visible paragraph']) expect(output).toContain(value);
  for (const value of [
    secret,
    hex,
    child,
    db,
    'Secret child',
    'Secret database',
    'Secret ancestor',
    'Mention secret',
    'Markdown secret',
    'HTML secret',
    'Multiline synced secret',
    'Relation title secret',
    'Rollup secret',
    'parent-data-source-schema',
    'database_preview',
    'preview row secret',
    'Tagged preview secret',
  ])
    expect(output).not.toContain(value);
  expect(await execute(ws.invoker(), rules, 'notion_fetch', { id: child })).toHaveProperty(
    'decision',
    'DENY',
  );
});
