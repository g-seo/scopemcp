import { expect, it } from 'vitest';
import { MASK, maskPageBody, maskText } from '../src/masking.js';
import { validRules, verifyMembership } from '../src/membership.js';
import { notionUrl, object, parseFetchResult } from '../src/notion-format.js';
import {
  appUrl,
  createNotionWorkspace,
  execute,
  fetchPreamble,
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

it.each([false, true])(
  'keeps live page content and strips sibling metadata (raw=%s)',
  async (raw) => {
    const ws = createNotionWorkspace(
      [
        {
          id: root,
          type: 'page',
          title: 'Allowed page',
          icon: raw ? 'null' : '{"type":"emoji","emoji":"📋"}',
          discussions: `Discussion secret ${appUrl(secret)}`,
          body: 'Visible paragraph',
        },
      ],
      { raw },
    );
    const result = await execute(ws.invoker(), [scopeRule(root)], 'notion_fetch', { id: root });
    expect(result).toMatchObject({
      decision: 'ALLOW',
      sanitizedPayload: { id: root, type: 'page' },
    });
    const text = object(result.sanitizedPayload)?.text;
    expect(text).toContain('Visible paragraph');
    for (const hidden of [
      'Here is the result',
      'iconMetadata',
      '📋',
      'page-discussions',
      'Discussion secret',
      hex,
    ]) {
      expect(text).not.toContain(hidden);
    }
  },
);

const pageOpen = `<page url="${appUrl(root)}?pvs=204">`;
const page = `${pageOpen}<content>Visible paragraph</content></page>`;

function fetchResult(text: string) {
  return { content: [{ type: 'text', text }] };
}

async function membershipProof() {
  const upstream = { invoke: async () => fetchResult(page) };
  const proof = await verifyMembership(upstream, validRules([scopeRule(root)]), root);
  if ('deny' in proof) throw new Error(proof.deny);
  return proof;
}

it('drops unknown sibling metadata and text, including nested tags and quoted delimiters', async () => {
  const icon = JSON.stringify({
    type: 'external',
    title: '</iconMetadata>',
    external: { url: appUrl(secret) },
  });
  const body = `${fetchPreamble('Page', root)}${pageOpen}
Narrative secret
<iconMetadata>${icon}</iconMetadata>
<custom-meta><nested>Custom secret ${notionUrl(secret)}</nested></custom-meta>
<content>Visible paragraph</content>
</page>`;
  const sanitized = maskPageBody(body, await membershipProof());
  expect(sanitized).toBe(`${pageOpen}\n<content>Visible paragraph</content>\n</page>`);
});

it.each([
  `Unexpected pre-root text\n${page}`,
  `<iconMetadata>null</iconMetadata>${page}`,
  fetchPreamble('Page', secret) + page,
  fetchPreamble('Database', root) + page,
  `${pageOpen}<iconMetadata>null<content>Private</content></page>`,
  `${pageOpen}<custom-meta>Secret<content>Private</content></page>`,
  `${pageOpen}<content>Visible paragraph</content>`,
  `${pageOpen}<views><view>{}</view></wrong></page>`,
])('fails closed on malformed fetch body %s', async (body) => {
  expect(parseFetchResult(fetchResult(body))).toBeNull();
  expect(maskPageBody(body, await membershipProof())).toBe(MASK);
});

it.each([
  { url: appUrl(root), metadata: { type: 'database' } },
  { url: appUrl(secret), metadata: { type: 'page' } },
])('rejects an envelope that disagrees with the preamble %j', (envelope) => {
  const text = JSON.stringify({ ...envelope, text: fetchPreamble('Page', root) + page });
  expect(parseFetchResult(fetchResult(text))).toBeNull();
});
