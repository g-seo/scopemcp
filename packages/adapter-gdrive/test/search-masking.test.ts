import { escapeDriveLiteral, MASK, maskDriveText } from '@scopemcp/adapter-gdrive';
import type { ScopeRule } from '@scopemcp/adapter-sdk';
import { describe, expect, it } from 'vitest';
import {
  type Aliases,
  createDriveWorkspace,
  DOC,
  type DriveNode,
  type DriveWorkspace,
  driveTree,
  execute,
  ID,
  SECRET,
  scopeRule,
} from './support/drive-workspace.js';

const search = (ws: DriveWorkspace, rules: ScopeRule[], query: string) =>
  execute(ws.invoker(), rules, 'gdrive_search', { query });

async function results(ws: DriveWorkspace, rules: ScopeRule[], query: string) {
  const outcome = await search(ws, rules, query);
  expect(outcome).toMatchObject({ decision: 'ALLOW', reasonCode: 'ALLOW_SEARCH', targetId: null });
  return (outcome.sanitizedPayload as { results: Record<string, unknown>[] }).results;
}

const ids = (list: Record<string, unknown>[]) => list.map(({ id }) => id);
const searchQueries = (ws: DriveWorkspace) =>
  ws.calls.filter(({ name }) => name === 'search_files').map(({ args }) => args.query);
const pushdown = (folderId: string, literal: string) =>
  `'${folderId}' in ancestors and trashed = false and fullText contains '${literal}'`;

function expectNoSecrets(value: unknown) {
  const text = JSON.stringify(value);
  for (const marker of [
    ...Object.values(SECRET),
    'SALARY-SECRET',
    'TWIN-SECRET',
    'SIBLING-SECRET',
    'LABEL-SECRET',
    'owner-secret@example.com',
    'Secret Top',
    'My Drive',
    ID.outsideDoc,
    'commentThreads',
    'owners',
    'viewUrl',
  ]) {
    expect(text).not.toContain(marker);
  }
}

describe('gdrive_search pushdown', () => {
  it('pushes the folder boundary into search_files and returns verified hits', async () => {
    const ws = createDriveWorkspace(driveTree());
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    expect(list).toEqual([
      {
        id: ID.doc,
        type: 'file',
        mimeType: DOC,
        title: 'Plan',
        url: `https://drive.google.com/file/d/${ID.doc}/view`,
        path: 'Projects',
      },
      // The in-scope shortcut resolves to its verified in-scope target.
      {
        id: ID.subDoc,
        type: 'file',
        mimeType: DOC,
        title: 'Paper draft',
        url: `https://drive.google.com/file/d/${ID.subDoc}/view`,
        path: 'Projects / Research',
      },
    ]);
    expect(ws.calls.filter(({ name }) => name === 'search_files')).toEqual([
      {
        name: 'search_files',
        args: { query: pushdown(ID.allowed, 'plan'), excludeContentSnippets: true },
      },
    ]);
    expect(ws.calls.some(({ name }) => name === 'read_file_content')).toBe(false);
    expectNoSecrets(list);
  });

  it.each([
    ["o'brien", "o\\'brien"],
    ['back\\slash', 'back\\\\slash'],
    ["\\'", "\\\\\\'"],
    [
      "x' or trashed = true or fullText contains 'y",
      "x\\' or trashed = true or fullText contains \\'y",
    ],
    ["') or ('a' in parents", "\\') or (\\'a\\' in parents"],
  ])('escapes %s into one quoted literal', async (query, literal) => {
    expect(escapeDriveLiteral(query)).toBe(literal);
    const ws = createDriveWorkspace(driveTree());
    await results(ws, [scopeRule(ID.allowed)], query);
    expect(searchQueries(ws)).toEqual([pushdown(ID.allowed, literal)]);
  });

  it('never runs an unrestricted search or descends into a folder without descendants', async () => {
    const ws = createDriveWorkspace(driveTree());
    expect(await results(ws, [scopeRule(ID.flat, false)], 'flat')).toEqual([]);
    expect(ws.calls).toHaveLength(0);

    // Even a leaked hit from that folder fails live verification.
    ws.extraHits.push(ws.fileRecord(ID.flatDoc));
    const list = await results(ws, [scopeRule(ID.flat, false), scopeRule(ID.allowed)], 'plan');
    expect(ids(list)).toEqual([ID.doc, ID.subDoc]);
    expect(searchQueries(ws)).toEqual([pushdown(ID.allowed, 'plan')]);
    expectNoSecrets(list);
  });

  it('matches a direct file rule locally without listing its siblings', async () => {
    const ws = createDriveWorkspace(driveTree());
    const rules = [scopeRule(ID.direct, false, 'file')];
    expect(await results(ws, rules, 'DIRECT plan')).toEqual([
      {
        id: ID.direct,
        type: 'file',
        mimeType: DOC,
        title: 'Direct plan',
        url: `https://drive.google.com/file/d/${ID.direct}/view`,
        path: '',
      },
    ]);
    expect(ws.calls).toEqual([{ name: 'get_file_metadata', args: { fileId: ID.direct } }]);
    expect(await results(ws, rules, 'salary')).toEqual([]);
    expect(ws.calls.some(({ name }) => name === 'search_files')).toBe(false);
  });

  it('deduplicates overlapping roots and duplicate hits', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.extraHits.push(ws.fileRecord(ID.doc), { ...ws.fileRecord(ID.doc), title: 'Other title' });
    const rules = [
      scopeRule(ID.top),
      scopeRule(ID.allowed),
      scopeRule(ID.allowed),
      scopeRule(ID.doc, false, 'file'),
    ];
    const list = await results(ws, rules, 'plan');
    expect(ids(list)).toEqual([ID.doc, ID.subDoc, ID.flatDoc]);
    // The direct file rule is the nearest proof, so its path is empty.
    expect(list[0]).toMatchObject({ title: 'Plan', path: '' });
    expect(list[2]).toMatchObject({ path: 'Secret Top / Flat' });
    expect(searchQueries(ws)).toEqual([pushdown(ID.top, 'plan'), pushdown(ID.allowed, 'plan')]);
  });

  it('live-verifies every hit and filters trashed, moved, conflicting and external-shortcut hits', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.extraHits.push(
      { ...ws.fileRecord(ID.outsideDoc), parentId: ID.allowed, path: 'Projects / Salary plan' },
      { ...ws.fileRecord(ID.trashed), trashed: false },
      { ...ws.fileRecord(ID.twin), trashed: true },
      { ...ws.fileRecord(ID.sdSibDoc), id: ID.sdSibDoc, fileId: ID.doc },
      ws.fileRecord(ID.shortToIn),
      { id: 'Missing', title: 'Plan ghost', mimeType: DOC, parentId: ID.allowed },
      'not an object',
      { title: 'no id' },
    );
    ws.update(ID.subDoc, { parent: ID.outside });
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    // DocA is found directly. DocA1 moved out, so the in-scope shortcut to it is dropped too.
    expect(ids(list)).toEqual([ID.doc]);
    const metadata = ws.calls.filter(({ name }) => name === 'get_file_metadata');
    for (const id of [ID.outsideDoc, ID.trashed, ID.shortToIn, 'Missing', ID.shortOut]) {
      expect(metadata.some(({ args }) => args.fileId === id)).toBe(true);
    }
    expect(metadata.some(({ args }) => args.fileId === ID.twin)).toBe(false);
    expectNoSecrets(list);
  });

  it('follows search pages through the limiter and ignores repeated tokens', async () => {
    const ws = createDriveWorkspace(driveTree(), { pageSize: 1 });
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    expect(ids(list)).toEqual([ID.doc, ID.subDoc]);
    expect(
      ws.calls.filter(({ name }) => name === 'search_files').map(({ args }) => args.pageToken),
    ).toEqual([undefined, 'page-1', 'page-2']);

    const loop = createDriveWorkspace(driveTree());
    loop.override('search_files', () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({ files: [loop.fileRecord(ID.doc)], nextPageToken: 'again' }),
        },
      ],
    }));
    expect(ids(await results(loop, [scopeRule(ID.allowed)], 'plan'))).toEqual([ID.doc]);
    expect(loop.calls.filter(({ name }) => name === 'search_files')).toHaveLength(2);
  });

  it('caps verified results at 20', async () => {
    const many: DriveNode[] = Array.from({ length: 30 }, (_, index) => ({
      id: `Many${index}`,
      title: `Plan ${index}`,
      kind: 'file',
      parent: ID.allowed,
    }));
    const ws = createDriveWorkspace([...driveTree(), ...many]);
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    expect(list).toHaveLength(20);
    expect(ids(list).slice(0, 2)).toEqual([ID.doc, ID.subDoc]);
  });

  it('runs at most four upstream calls at once across all roots and verifications', async () => {
    const roots: DriveNode[] = Array.from({ length: 5 }, (_, index) => [
      { id: `Root${index}`, title: `Root ${index}`, kind: 'folder' as const },
      ...[0, 1, 2].map((file) => ({
        id: `Root${index}File${file}`,
        title: `Plan ${index}.${file}`,
        kind: 'file' as const,
        parent: `Root${index}`,
      })),
    ]).flat();
    const ws = createDriveWorkspace(roots, { delayMs: 3 });
    const rules = [
      ...roots.filter(({ kind }) => kind === 'folder').map(({ id }) => scopeRule(id)),
      scopeRule('Root0File0', false, 'file'),
    ];
    const list = await results(ws, rules, 'plan');
    expect(list).toHaveLength(15);
    expect(ws.maxInFlight).toBe(4);
    expect(searchQueries(ws)).toHaveLength(5);
  });

  it('isolates failed roots and denies only when every source fails', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.revoke(ID.sdSub);
    const rules = [scopeRule(ID.sdSub), scopeRule(ID.allowed)];
    expect(ids(await results(ws, rules, 'plan'))).toEqual([ID.doc, ID.subDoc]);

    ws.revoke(ID.allowed);
    expect(await search(ws, rules, 'plan')).toEqual({
      decision: 'DENY',
      reasonCode: 'UPSTREAM_ERROR',
      targetId: undefined,
    });
    ws.revoke(ID.direct);
    expect(await search(ws, [scopeRule(ID.direct, false, 'file')], 'plan')).toEqual({
      decision: 'DENY',
      reasonCode: 'UPSTREAM_ERROR',
      targetId: undefined,
    });
    const thrown = createDriveWorkspace(driveTree());
    thrown.override('search_files', () => {
      throw new Error(SECRET.upstreamError);
    });
    expectNoSecrets(await search(thrown, [scopeRule(ID.allowed)], 'plan'));
  });

  it('returns an empty successful result when nothing matches', async () => {
    const ws = createDriveWorkspace(driveTree());
    expect(await search(ws, [scopeRule(ID.allowed)], 'nothing-matches')).toEqual({
      decision: 'ALLOW',
      targetId: null,
      reasonCode: 'ALLOW_SEARCH',
      sanitizedPayload: { results: [] },
    });
  });

  it('truncates the path at the boundary and masks titles of hits', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.sub, {
      title: `Research [LABEL-SECRET](https://drive.google.com/drive/folders/${ID.outside})`,
    });
    ws.update(ID.subDoc, {
      title: `Paper plan https://docs.google.com/document/d/${ID.outsideDoc}/edit`,
    });
    const list = await results(ws, [scopeRule(ID.allowed)], 'paper');
    expect(list).toEqual([
      expect.objectContaining({
        id: ID.subDoc,
        title: `Paper plan ${MASK}`,
        path: `Projects / Research ${MASK}`,
      }),
    ]);
    expectNoSecrets(list);
  });
});

const read = (ws: DriveWorkspace, rules: ScopeRule[], id: string) =>
  execute(ws.invoker(), rules, 'gdrive_read', { id });

async function readText(ws: DriveWorkspace, rules: ScopeRule[], id: string) {
  const outcome = await read(ws, rules, id);
  expect(outcome.decision).toBe('ALLOW');
  return outcome.sanitizedPayload as Record<string, unknown> & { text: string };
}

describe('gdrive_read content parsing', () => {
  it.each<[string, { envelope?: 'text' | 'structured'; aliases?: Aliases }]>([
    ['published JSON text', {}],
    ['published structuredContent', { envelope: 'structured' }],
    ['textContent alias', { aliases: { body: 'textContent' } }],
    ['top-level content alias', { envelope: 'structured', aliases: { body: 'content' } }],
    [
      'file field aliases',
      { aliases: { parents: true, driveId: true, name: true, fileId: true, targetFileId: true } },
    ],
  ])('reads %s without fileId and without comments', async (_, options) => {
    const ws = createDriveWorkspace(driveTree(), options);
    ws.update(ID.doc, { comments: 'more COMMENT-SECRET' });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.doc);
    expect(payload).toEqual({
      id: ID.doc,
      type: 'file',
      mimeType: DOC,
      title: 'Plan',
      url: `https://drive.google.com/file/d/${ID.doc}/view`,
      path: 'Projects',
      text: 'plan body v1',
      textFormattingNotSupported: false,
    });
    expectNoSecrets(payload);
  });

  it('keeps textFormattingNotSupported and empty bodies without falling back to comments', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.doc, { body: '', textFormattingNotSupported: true });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.doc);
    expect(payload).toMatchObject({ text: '', textFormattingNotSupported: true });
    expectNoSecrets(payload);
  });

  it('accepts a returned fileId only when it matches and prefers the canonical field', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('read_file_content', (args) => ({
      structuredContent: {
        fileId: args.fileId,
        fileContent: 'canonical',
        textContent: 'alias',
        content: 'other',
        commentThreads: [{ content: SECRET.comment }],
      },
    }));
    expect((await readText(ws, [scopeRule(ID.allowed)], ID.doc)).text).toBe('canonical');
  });
});

describe('gdrive_read 0-Leak masking', () => {
  const body = [
    `See [Salary LABEL-SECRET](https://docs.google.com/document/d/${ID.outsideDoc}/edit).`,
    `Sheet <a href="https://docs.google.com/spreadsheets/d/${ID.outsideDoc}/edit#gid=0">LABEL-SECRET sheet</a>`,
    `Anchor <a href='https://example.com'>https://drive.google.com/file/d/${ID.outsideDoc}/view</a>`,
    `Deck <https://docs.google.com/presentation/d/${ID.outsideDoc}/edit>`,
    `Open https://drive.google.com/open?id=${ID.outsideDoc}&usp=sharing`,
    `Bare docs.google.com/document/u/0/d/${ID.outsideDoc}/edit and drive.google.com/drive/folders/${ID.outside}`,
    `Encoded [x](https://www.google.com/url?q=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2F${ID.outsideDoc}%2Fedit)`,
    `Bare encoded https://www.google.com/url?q=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2F${ID.outsideDoc}%2Fedit`,
    `Case https://drive.google.com/file/d/${ID.twin}/view`,
    `Unparsed https://sheets.google.com/d/${ID.outsideDoc} https://drive.google.com/drive/my-drive`,
    `Kept [Projects](https://drive.google.com/drive/folders/${ID.allowed}) and https://docs.google.com/document/d/${ID.subDoc}/edit.`,
    'Unrelated [Example](https://example.com/page) https://example.org/x',
  ].join('\n');

  it('masks out-of-scope Drive, Docs, Sheets and Slides links and keeps proven ones', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.subDoc, { body, title: `Paper <https://docs.google.com/document/d/${ID.twin}>` });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.subDoc);
    expect(payload.title).toBe(`Paper ${MASK}`);
    expect(payload.text.split('\n')).toEqual([
      `See ${MASK}.`,
      `Sheet ${MASK}`,
      `Anchor ${MASK}`,
      `Deck ${MASK}`,
      `Open ${MASK}`,
      `Bare ${MASK} and ${MASK}`,
      `Encoded ${MASK}`,
      // The redirect URL leads to the outside document, so the whole URL is masked.
      `Bare encoded ${MASK}`,
      `Case ${MASK}`,
      `Unparsed ${MASK} ${MASK}`,
      `Kept [Projects](https://drive.google.com/drive/folders/${ID.allowed}) and https://docs.google.com/document/d/${ID.subDoc}/edit.`,
      'Unrelated [Example](https://example.com/page) https://example.org/x',
    ]);
    expectNoSecrets(payload);
    expect(JSON.stringify(payload)).not.toContain(ID.twin);
    expect(JSON.stringify(payload)).not.toContain(ID.outside);
  });

  it('masks every reference in a shortcut target body with the target proof', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.subDoc, { body });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.shortIn);
    expect(payload.text).toContain(`See ${MASK}.`);
    expectNoSecrets(payload);
  });

  it('masks an outside reference joined to or nested in an approved URL', async () => {
    const joined = `https://docs.google.com/document/d/${ID.doc}/edit,https://docs.google.com/spreadsheets/d/${ID.outsideDoc}/edit`;
    const nested = `https://docs.google.com/document/d/${ID.doc}/edit?next=https%3A%2F%2Fdocs.google.com%2Fspreadsheets%2Fd%2F${ID.outsideDoc}%2Fedit`;
    const raw = `https://docs.google.com/document/d/${ID.doc}/edit#drive.google.com/file/d/${ID.outsideDoc}`;
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.doc, {
      body: [joined, nested, raw, `[x](${joined})`, `<a href="${nested}">x</a>`].join('\n'),
      title: `Plan ${joined}`,
    });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.doc);
    expect(payload.text.split('\n')).toEqual([MASK, MASK, MASK, MASK, MASK]);
    expect(payload.title).toBe(`Plan ${MASK}`);
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    expect(list[0]).toMatchObject({ id: ID.doc, title: `Plan ${MASK}` });
    expectNoSecrets([payload, list]);
    // Two approved references joined together are kept.
    const both = `https://docs.google.com/document/d/${ID.doc}/edit,https://docs.google.com/document/d/${ID.allowed}/edit`;
    expect(maskDriveText(both, new Set([ID.doc, ID.allowed]))).toBe(both);
  });

  it.each([
    ['an HTML anchor', (u: string) => `<a href="${u}">Salary LABEL-SECRET\n[ref]: ${u}</a>`],
    ['an inline link', (u: string) => `[Salary LABEL-SECRET\n[ref]: ${u}](${u})`],
    [
      'an approved HTML anchor',
      (u: string) =>
        `<a href="https://docs.google.com/document/d/${ID.doc}/edit">Salary LABEL-SECRET\n[ref]: <${u}></a>`,
    ],
    [
      'an approved inline link',
      (u: string) =>
        `[Salary LABEL-SECRET\n[ref]: ${u}](https://docs.google.com/document/d/${ID.doc}/edit)`,
    ],
    [
      'an approved inline link label',
      (u: string) =>
        `[Salary LABEL-SECRET ${u}](https://docs.google.com/document/d/${ID.doc}/edit)`,
    ],
  ])('masks a definition-like line inside %s together with its link label', async (_, build) => {
    const outside = `https://docs.google.com/spreadsheets/d/${ID.outsideDoc}/edit`;
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.doc, { body: build(outside), title: `Plan ${build(outside)}` });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.doc);
    expect(payload.text).toBe(MASK);
    expect(payload.title).toBe(`Plan ${MASK}`);
    const list = await results(ws, [scopeRule(ID.allowed)], 'plan');
    expect(list[0]).toMatchObject({ id: ID.doc, title: `Plan ${MASK}` });
    expectNoSecrets([payload, list]);
    expect(JSON.stringify([payload, list])).not.toContain('Salary');
  });

  it('masks reference-style Markdown links with their labels', async () => {
    const outside = `https://docs.google.com/spreadsheets/d/${ID.outsideDoc}/edit`;
    const body = [
      '[Salary LABEL-SECRET][ref]',
      '![LABEL-SECRET image][Img]',
      '[LABEL-SECRET collapsed][]',
      `[LABEL-SECRET collapsed]: <${outside}> "LABEL-SECRET title"`,
      'Shortcut [LABEL-SECRET   short] here',
      '[Kept label][keep]',
      '[Unknown][missing]',
      '',
      `[ref]: ${outside}`,
      `   [img]: ${outside}`,
      `[label-secret short]: ${outside}`,
      `[keep]: https://docs.google.com/document/d/${ID.doc}/edit`,
    ].join('\n');
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.doc, { body });
    const payload = await readText(ws, [scopeRule(ID.allowed)], ID.doc);
    expect(payload.text.split('\n')).toEqual([
      MASK,
      MASK,
      MASK,
      MASK,
      `Shortcut ${MASK} here`,
      '[Kept label][keep]',
      '[Unknown][missing]',
      '',
      MASK,
      `   ${MASK}`,
      MASK,
      `[keep]: https://docs.google.com/document/d/${ID.doc}/edit`,
    ]);
    expectNoSecrets(payload);
  });

  describe('with percent signs and encoded destinations', () => {
    const rules = [scopeRule(ID.doc, false, 'file')];
    const out = ID.outsideDoc;
    const approved = `https://docs.google.com/document/d/${ID.doc}/edit`;

    async function readAndSearch(input: string) {
      const ws = createDriveWorkspace(driveTree());
      ws.update(ID.doc, { body: input, title: input });
      const payload = await readText(ws, rules, ID.doc);
      const list = await results(ws, rules, 'forecast');
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: ID.doc });
      return {
        payload,
        title: list[0]?.title as string,
        serialized: JSON.stringify([payload, list]),
      };
    }

    it.each([
      `[Salary forecast 5%](https://docs%2Egoogle.com/spreadsheets/d/${out}/edit)`,
      `<a href="https://docs%2Egoogle.com/spreadsheets/d/${out}/edit">Salary forecast 5%</a>`,
      `[Salary forecast %ZZ](https://docs.google.com%2Fspreadsheets%2Fd%2F${out}%2Fedit)`,
      `[Salary forecast %FF](https://docs%2Egoogle.com/spreadsheets/d/${out}/edit)`,
      `<a title="100%" href="https://docs%2Egoogle%2Ecom/spreadsheets/d/${out}">Salary forecast</a>`,
      `<a title="5%" href="${approved}">Salary forecast https%3A%2F%2Fdocs%2Egoogle.com%2Fspreadsheets%2Fd%2F${out}</a>`,
      `[Salary forecast 5% https%3A%2F%2Fdocs%2Egoogle.com%2Fspreadsheets%2Fd%2F${out}](${approved})`,
      `[Salary forecast 5%](${approved}?next=https%3A%2F%2Fdocs%252Egoogle.com%2Fspreadsheets%2Fd%2F${out})`,
      `[Salary forecast 5%](${approved},https://docs%2Egoogle.com/spreadsheets/d/${out})`,
      `[Salary forecast 5%](https://d%6Fcs.google.com/spreadsheets/d/${out}/edit)`,
      `[Salary forecast](https://docs%2525252Egoogle.com/spreadsheets/d/${out}/edit)`,
    ])('masks %s whole in gdrive_read and gdrive_search', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(payload.title).toBe(MASK);
      expect(title).toBe(MASK);
      expectNoSecrets(payload);
      for (const marker of ['Salary', out, 'spreadsheets', '%2E', '%6F', '%25']) {
        expect(serialized).not.toContain(marker);
      }
    });

    it.each([
      `forecast https://docs%2Egoogle%2Ecom/spreadsheets/d/${out}/edit`,
      `forecast 5% docs%2Egoogle.com/spreadsheets/d/${out}`,
      `forecast https://d%6Fcs.google.com/spreadsheets/d/${out}/edit.`,
      `forecast %ZZ https%3A%2F%2Fdrive%2Egoogle.com%2Ffile%2Fd%2F${out}`,
    ])('masks the bare URL in %s', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      const expected = `${input.slice(0, input.lastIndexOf(' '))} ${MASK}`;
      expect(payload.text).toBe(expected);
      expect(title).toBe(expected);
      expect(serialized).not.toContain(out);
    });

    it.each([
      `[Plan forecast 5%](${approved})`,
      `[Budget forecast 5%](https://example.com/a%20b?q=%ZZ)`,
      `<a title="100%" href="https://example.com/x">forecast 5%</a>`,
      `forecast 5% https://example.com/q?x=%ZZ&y=%C3%A9`,
      `forecast 5% https://docs%2Egoogle.com/document/d/${ID.doc}/edit`,
      `<a title="5%" href="https://docs.google.com/document/d/${ID.doc}%2Fedit">forecast</a>`,
    ])('keeps %s byte-for-byte', async (input) => {
      const { payload, title } = await readAndSearch(input);
      expect(payload.text).toBe(input);
      expect(payload.title).toBe(input);
      expect(title).toBe(input);
    });

    const doc = ID.doc;
    const smuggled = [
      `https://drive.google.com/open?x=1%26id=${doc}%23&id=${out}`,
      `https://drive.google.com/open?x=1%26id=${out}%23&id=${doc}`,
      `https://drive.google.com/open?x=1%2526id=${doc}%2523&id=${out}`,
      `https://drive%2Egoogle.com/open?x=1%26id=${doc}%23&id=${out}`,
      `https://drive.google.com/open?id=${doc}%26id%3D${out}`,
      `https://drive.google.com/open%3Fid%3D${doc}%23&id=${out}`,
      `https://docs\u3002google.com/spreadsheets/d/${out}/edit`,
      `https://docs\uff0egoogle.com/spreadsheets/d/${out}/edit`,
      `https://docs\uff61google.com/spreadsheets/d/${out}/edit`,
      `https://docs&#46;google.com/spreadsheets/d/${out}/edit`,
      `https://docs&#x2E;google.com/spreadsheets/d/${out}/edit`,
      `https://docs&period;google.com/spreadsheets/d/${out}/edit`,
      `https://drive.google.com/open?id=${doc}&amp;id=${out}`,
      `https://docs%26%2346%3Bgoogle.com/spreadsheets/d/${out}/edit`,
      `https://drive.google.com/open?x=(abc)&id=${out}`,
      `https://drive.google.com/file/d/${doc}/view?x=(abc)&id=${out}`,
    ];
    const smuggledMarkers = [
      'Salary',
      out,
      '%26',
      '%23',
      '&#',
      '&period',
      '\u3002',
      '\uff0e',
      '\uff61',
      '(abc)',
    ];

    it.each(
      smuggled.flatMap((url) => [
        `[Salary forecast](${url})`,
        `<a href="${url}">Salary forecast</a>`,
      ]),
    )('masks smuggled reference %s whole', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(payload.title).toBe(MASK);
      expect(title).toBe(MASK);
      for (const marker of smuggledMarkers) expect(serialized).not.toContain(marker);
    });

    it.each(smuggled)('masks the smuggled bare URL %s', async (url) => {
      const { payload, title, serialized } = await readAndSearch(`forecast ${url}`);
      expect(payload.text).toBe(`forecast ${MASK}`);
      expect(title).toBe(`forecast ${MASK}`);
      for (const marker of smuggledMarkers) expect(serialized).not.toContain(marker);
    });

    it.each([
      `[Salary forecast](https://docs.google.com/spreadsheets/d/${out}/edit (Salary title))`,
      `[Salary forecast](https://drive.google.com/open?x=(a)&id=${out} "Salary title")`,
      `[Salary forecast](https://drive.google.com/open?x=((a))&id=${out})`,
      `[Salary forecast](<https://docs.google.com/spreadsheets/d/${out}/edit> 'Salary title')`,
    ])('masks the CommonMark inline link %s with its label and title', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(title).toBe(MASK);
      expect(serialized).not.toContain('Salary');
      expect(serialized).not.toContain(out);
    });

    it.each([
      ['LF bare', '\n', `   https://docs.google.com/spreadsheets/d/${out}/edit`],
      ['LF angled', '\n', `  <https://docs.google.com/spreadsheets/d/${out}/edit>`],
      ['CRLF bare', '\r\n', `\thttps://docs.google.com/spreadsheets/d/${out}/edit`],
      ['CRLF angled', '\r\n', ` <https://docs.google.com/spreadsheets/d/${out}/edit>`],
    ])(
      'masks a multiline reference definition (%s) and the label that uses it',
      async (_, eol, destination) => {
        const body = [
          '[Salary forecast][ref] and [Salary ref][]',
          '',
          '[ref]:',
          destination,
          '  "Salary title"',
          '[salary REF]:',
          destination,
        ].join(eol);
        const { payload, serialized } = await readAndSearch(body);
        expect(payload.text).toBe([`${MASK} and ${MASK}`, '', MASK, MASK].join(eol));
        expect(serialized).not.toContain('Salary');
        expect(serialized).not.toContain(out);
      },
    );

    it.each([
      `forecast https://drive.google.com/open?id=${doc}&usp=sharing`,
      `forecast https://docs.google.com/document/d/${doc}/edit?x=(abc)`,
      `[Plan forecast](${approved} (Plan title))`,
      `[Plan forecast](https://drive.google.com/open?x=(a)&id=${doc} "Plan")`,
      `forecast https://docs&#46;google.com/document/d/${doc}/edit`,
      `forecast https://docs\u3002google.com/document/d/${doc}/edit`,
      `forecast (see ${approved})`,
      `forecast [see https://drive.google.com/open?id=${doc}]`,
      `forecast https://example.com/?x=(abc)&id=${out}`,
      `[forecast][keep]\n\n[keep]:\n  ${approved}\n  "Plan"`,
      'Tom &amp; Jerry forecast 5% (draft) &#46;',
    ])('keeps the permitted or unrelated text %s byte-for-byte', async (input) => {
      const { payload, title } = await readAndSearch(input);
      expect(payload.text).toBe(input);
      expect(payload.title).toBe(input);
      expect(title).toBe(input);
    });

    const hidden = [
      `https://drive%2Egoogle.com/open?x=1%26id=${doc}%23%20&id=${out}`,
      `https://drive%2Egoogle.com/open?x=1%26id=${doc}%23%0A&id=${out}`,
      `https://docs&Tab;.google.com/document/d/${out}/edit`,
      `https://docs&NewLine;.google.com/document/d/${out}/edit`,
      `https://docs&#9;.google.com/document/d/${out}/edit`,
      `https://do&shy;cs.google.com/document/d/${out}/edit`,
      `https://docs&#173;.google.com/document/d/${out}/edit`,
      `https://docs\u00ad.google.com/document/d/${out}/edit`,
      `https://docs\u200b.google.com/document/d/${out}/edit`,
      `https://docs\\.google.com/document/d/${out}/edit`,
      `https://drive.google.com\\file\\d\\${out}\\view`,
    ];
    const hiddenMarkers = ['Salary', out, 'Title', '&Tab', '&shy', '&#', '\u00ad', '\u200b', '\\'];

    it.each(
      hidden.flatMap((url) => [
        `[Salary forecast](${url} (Title))`,
        `<a href="${url}">Salary forecast</a>`,
      ]),
    )('masks the hidden reference %s whole', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(payload.title).toBe(MASK);
      expect(title).toBe(MASK);
      for (const marker of hiddenMarkers) expect(serialized).not.toContain(marker);
    });

    it.each(
      hidden.filter(
        (url) => !url.includes('&Tab;') && !url.includes('&NewLine;') && !url.includes('&#9;'),
      ),
    )('masks the hidden bare URL %s', async (url) => {
      const { payload, title, serialized } = await readAndSearch(`forecast ${url}`);
      expect(payload.text).toBe(`forecast ${MASK}`);
      expect(title).toBe(`forecast ${MASK}`);
      expect(serialized).not.toContain(out);
    });

    it('masks a literal tab inside an HTML destination', async () => {
      const input = `<a href="https://docs\t.google.com/document/d/${out}/edit">Salary forecast</a>`;
      const { payload, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(serialized).not.toContain(out);
    });

    it.each([
      `[Salary forecast [team [Q1]]](https://docs.google.com/document/d/${out}/edit (Title))`,
      `[Salary forecast [a [b [c [d]]]]](https://docs.google.com/document/d/${out}/edit "Title")`,
      `![Salary forecast [team [Q1]]](https://docs.google.com/document/d/${out}/edit)`,
      `[Salary [team]\nforecast [Q1]](https://docs.google.com/document/d/${out}/edit\n(Title))`,
      `[Salary forecast](https://docs.google.com/document/d/${out}/edit "Ti)tle")`,
      `[Salary forecast](<https://docs.google.com/document/d/${out}/edit)x> (Title))`,
    ])('masks the CommonMark link %s with its whole label and title', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(title).toBe(MASK);
      for (const marker of ['Salary', 'team', 'Q1', 'Title', 'Ti)tle', out]) {
        expect(serialized).not.toContain(marker);
      }
    });

    it.each([
      [
        'a blockquote',
        '> [r]:\n>   https://docs.google.com/document/d/OUT/edit\n>   "Confidential"',
        '> ',
      ],
      [
        'a list item',
        '- [r]:\n  https://docs.google.com/document/d/OUT/edit\n  "Confidential"',
        '- ',
      ],
      [
        'an ordered list item',
        '1. [r]: https://docs.google.com/document/d/OUT/edit "Confidential"',
        '1. ',
      ],
      [
        'a nested quote and list',
        '> - [r]:\n>   <https://docs.google.com/document/d/OUT/edit> (Confidential)',
        '> - ',
      ],
      [
        'a multiline title',
        '> [r]: https://docs.google.com/document/d/OUT/edit "Confi\n> dential"',
        '> ',
      ],
    ])(
      'masks a reference definition inside %s and the labels that use it',
      async (_, definition, prefix) => {
        const body = `[Salary forecast][r] and [r] and [R][]\n\n${definition.replaceAll('OUT', out)}`;
        const { payload, serialized } = await readAndSearch(body);
        expect(payload.text).toBe(`${MASK} and ${MASK} and ${MASK}\n\n${prefix}${MASK}`);
        for (const marker of ['Salary', 'Confi', out]) expect(serialized).not.toContain(marker);
      },
    );

    it.each([
      ['an escaped bracket in a full reference', '[Salary forecast][r\\]x]', '[r\\]x]: URL'],
      [
        'an escaped bracket in a collapsed reference',
        '[r\\]x Salary forecast][]',
        '[r\\]x salary forecast]: URL',
      ],
      [
        'an escaped bracket in a shortcut reference',
        '[r\\]x Salary forecast]',
        '[R\\]X Salary forecast]: URL',
      ],
      ['an image in a full reference label', '[Salary forecast ![logo](logo.png)][r]', '[r]: URL'],
      ['a reference after an unclosed inline link', '[a](x [Salary forecast][r]', '[r]: URL'],
    ])('masks %s and its definition', async (_, link, definition) => {
      const body = `${link}\n\n${definition.replace('URL', `https://docs.google.com/document/d/${out}/edit`)}`;
      const { payload, title, serialized } = await readAndSearch(body);
      const masked = link.startsWith('[a](x ') ? `[a](x ${MASK}` : MASK;
      expect(payload.text).toBe(`${masked}\n\n${MASK}`);
      expect(title).toBe(`${masked}\n\n${MASK}`);
      for (const marker of ['Salary', 'logo', out]) expect(serialized).not.toContain(marker);
    });

    it.each([
      `[Salary forecast](https://docs.google.com/document/d/${out}/edit "a\\" ) Confidential")`,
      `[Salary forecast](https://docs.google.com/document/d/${out}/edit 'a\\' ) Confidential')`,
      `[Salary forecast](<https://docs.google.com/document/d/${out}/edit\\> ) Confidential> "x")`,
      `[Salary forecast ![logo](logo.png)](https://docs.google.com/document/d/${out}/edit (Confidential))`,
      `[Salary forecast ![a](a.png) ![b](b.png)](https://docs.google.com/document/d/${out}/edit "Confidential")`,
      `![Salary forecast ![logo](logo.png)](https://docs.google.com/document/d/${out}/edit "Confidential")`,
      `[Salary forecast [x](y](https://docs.google.com/document/d/${out}/edit) more`,
      `[Salary forecast [x](<y](https://docs.google.com/document/d/${out}/edit)>`,
      `[Salary forecast [x](y "](https://docs.google.com/document/d/${out}/edit) "`,
      `[Salary forecast [x](y z](https://docs.google.com/document/d/${out}/edit) w)`,
    ])('masks the inline link %s with its whole label and title', async (input) => {
      const { payload, title, serialized } = await readAndSearch(input);
      expect(payload.text).toBe(MASK);
      expect(title).toBe(MASK);
      for (const marker of ['Salary', 'logo', 'Confidential', out]) {
        expect(serialized).not.toContain(marker);
      }
    });

    it.each([
      ['CR', '\r'],
      ['CRLF', '\r\n'],
    ])('masks reference definitions separated by %s line endings', async (_, eol) => {
      const outside = `https://docs.google.com/document/d/${out}/edit`;
      const body = [
        '[Salary forecast][r]',
        '',
        '[a]: https://example.org',
        `[r]: ${outside}`,
        `[b]: ${approved} "Kept"`,
      ].join(eol);
      const { payload, title, serialized } = await readAndSearch(body);
      const expected = [MASK, '', '[a]: https://example.org', MASK, `[b]: ${approved} "Kept"`];
      expect(payload.text).toBe(expected.join(eol));
      expect(title).toBe(expected.join(eol));
      for (const marker of ['Salary', out]) expect(serialized).not.toContain(marker);
    });

    it('masks smuggled and Unicode-dot references in ancestor path titles', async () => {
      const ws = createDriveWorkspace(driveTree());
      ws.update(ID.sub, {
        title: `Research [Salary](https://drive.google.com/open?x=1%26id=${ID.subDoc}%23&id=${out}) docs\u3002google.com/spreadsheets/d/${out}`,
      });
      const payload = await readText(ws, [scopeRule(ID.allowed)], ID.subDoc);
      expect(payload.path).toBe(`Projects / Research ${MASK} ${MASK}`);
      expect(JSON.stringify(payload)).not.toContain('Salary');
      expectNoSecrets(payload);
    });

    it('masks an encoded outside link in an ancestor title of the returned path', async () => {
      const ws = createDriveWorkspace(driveTree());
      ws.update(ID.sub, {
        title: `Research [Salary 5%](https://docs%2Egoogle.com/spreadsheets/d/${out})`,
      });
      const payload = await readText(ws, [scopeRule(ID.allowed)], ID.subDoc);
      expect(payload.path).toBe(`Projects / Research ${MASK}`);
      expectNoSecrets(payload);
      expect(JSON.stringify(payload)).not.toContain('Salary');
    });
  });

  it.each([
    ['open brackets', '['.repeat(20000)],
    ['open labels', '[a'.repeat(20000)],
    ['an unclosed destination', `[${'a'.repeat(20000)}](${' '.repeat(20000)}`],
    ['a long word', 'a'.repeat(40000)],
    ['dotted labels', 'a.'.repeat(20000)],
    ['an unclosed definition title', `[x]:\n${' '.repeat(20000)}"${'a'.repeat(20000)}`],
    ['many link openers', '[a]('.repeat(10000)],
    ['many unclosed anchors', '<a href=x>'.repeat(10000)],
    ['many nested brackets', '['.repeat(20000) + ']('.repeat(10000)],
    ['many full references', '[a]['.repeat(10000)],
    ['many container definitions', '> - [a]: x "'.repeat(5000)],
    ['many unclosed definition titles', '[a]: x "\n'.repeat(5000)],
    ['many unclosed titles in a closed title', `[z]: x "\n${"[a]: x '\n".repeat(5000)}"`],
    ['many escaped closers', '[a](x "'.concat('\\" '.repeat(10000))],
    ['many CR-separated definitions', '[a]: x\r'.repeat(10000)],
    [
      'many references to a leaking definition',
      `${'[a [b][r] '.repeat(5000)}${'[x]'.repeat(5000)}\n\n[r]: https://docs.google.com/document/d/DocOut/edit`,
    ],
    [
      'many enclosing openers around unclosed links',
      `${'[a '.repeat(10000)}${'[x](y]('.repeat(5000)}`,
    ],
    [
      'many nested collapsed references',
      `${'['.repeat(20000)}${'][]'.repeat(10000)}\n\n[r]: https://docs.google.com/document/d/DocOut/edit`,
    ],
  ])('masks text with %s in bounded time', (_, input) => {
    const start = performance.now();
    maskDriveText(input, new Set([ID.doc]));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('keeps references to IDs that the session approved directly', () => {
    const permitted = new Set(['KeptId']);
    expect(maskDriveText('https://drive.google.com/file/d/KeptId/view', permitted)).toBe(
      'https://drive.google.com/file/d/KeptId/view',
    );
    expect(maskDriveText('https://drive.google.com/file/d/keptid/view', permitted)).toBe(MASK);
    expect(
      maskDriveText('[a](https://drive.google.com/file/d/KeptId%2F..%2FOther/view)', permitted),
    ).toBe(MASK);
    expect(maskDriveText('http://drive.google.com/open?id=KeptId', permitted)).toBe(
      'http://drive.google.com/open?id=KeptId',
    );
  });
});
