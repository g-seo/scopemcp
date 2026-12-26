import { MAX_DEPTH, MAX_HOPS } from '@scopemcp/adapter-gdrive';
import type { AdapterToolOutcome, ScopeRule } from '@scopemcp/adapter-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDriveWorkspace,
  DOC,
  type DriveNode,
  type DriveWorkspace,
  driveTree,
  execute,
  flush,
  ID,
  SECRET,
  scopeRule,
} from './support/drive-workspace.js';

const read = (ws: DriveWorkspace, rules: ScopeRule[], id: string) =>
  execute(ws.invoker(), rules, 'gdrive_read', { id });

const names = (ws: DriveWorkspace) => ws.calls.map(({ name, args }) => `${name}:${args.fileId}`);
const readCalls = (ws: DriveWorkspace) =>
  ws.calls.filter(({ name }) => name === 'read_file_content');

function expectDenied(outcome: AdapterToolOutcome, reasonCode: string, targetId: string) {
  expect(outcome).toEqual({ decision: 'DENY', reasonCode, targetId });
  expect(JSON.stringify(outcome)).not.toMatch(/SECRET|body/);
}

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  await flush();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('gdrive_read speculative read and Early-Stop walk', () => {
  it('starts read_file_content before the ancestor walk finishes and stops at the nearest boundary', async () => {
    const ws = createDriveWorkspace(driveTree());
    const parent = ws.hold(
      ({ name, args }) => name === 'get_file_metadata' && args.fileId === ID.sub,
    );
    const pending = read(ws, [scopeRule(ID.top), scopeRule(ID.allowed)], ID.subDoc);
    await parent.reached;
    expect(readCalls(ws).map(({ args }) => args)).toEqual([
      { fileId: ID.subDoc, includeComments: false },
    ]);
    expect(ws.events.indexOf(`start read_file_content:${ID.subDoc}`)).toBeLessThan(
      ws.events.indexOf(`start get_file_metadata:${ID.sub}`),
    );
    parent.release();
    expect(await pending).toEqual({
      decision: 'ALLOW',
      targetId: ID.subDoc,
      reasonCode: 'ALLOW_ANCESTOR',
      sanitizedPayload: {
        id: ID.subDoc,
        type: 'file',
        mimeType: DOC,
        title: 'Paper draft',
        url: `https://drive.google.com/file/d/${ID.subDoc}/view`,
        path: 'Projects / Research',
        text: 'paper body',
        textFormattingNotSupported: false,
      },
    });
    // The walk never fetches anything above the approved FolderA boundary.
    expect(names(ws)).toEqual([
      `get_file_metadata:${ID.subDoc}`,
      `read_file_content:${ID.subDoc}`,
      `get_file_metadata:${ID.sub}`,
      `get_file_metadata:${ID.allowed}`,
    ]);
  });

  it('runs the read concurrently with a slow ancestor walk', async () => {
    const ws = createDriveWorkspace(driveTree(), { delayMs: 5 });
    const outcome = await read(ws, [scopeRule(ID.allowed)], ID.subDoc);
    expect(outcome.decision).toBe('ALLOW');
    expect(ws.maxInFlight).toBe(2);
  });

  it('revalidates every call live with no caching', async () => {
    const ws = createDriveWorkspace(driveTree());
    const rules = [scopeRule(ID.allowed)];
    const text = async () => {
      const outcome = await read(ws, rules, ID.doc);
      return outcome.decision === 'ALLOW'
        ? (outcome.sanitizedPayload as { text: string }).text
        : outcome.reasonCode;
    };

    expect(await text()).toBe('plan body v1');
    ws.update(ID.doc, { body: 'plan body v2' });
    expect(await text()).toBe('plan body v2');
    ws.update(ID.doc, { parent: ID.outside });
    expect(await text()).toBe('NO_ANCESTOR_MATCH');
    ws.update(ID.doc, { parent: ID.allowed });
    expect(await text()).toBe('plan body v2');
    ws.revoke(ID.doc);
    expect(await text()).toBe('UPSTREAM_ERROR');
    ws.restore(ID.doc);
    expect(await text()).toBe('plan body v2');
    ws.revoke(ID.allowed);
    expect(await text()).toBe('ANCESTOR_UPSTREAM_ERROR');
    ws.restore(ID.allowed);
    ws.update(ID.doc, { trashed: true });
    expect(await text()).toBe('TRASHED');
    ws.update(ID.doc, { trashed: false });
    expect(await text()).toBe('plan body v2');
    expect(
      ws.calls.filter(({ name }) => name === 'get_file_metadata').length,
    ).toBeGreaterThanOrEqual(16);
  });

  it('allows a direct file rule without walking ancestors', async () => {
    const ws = createDriveWorkspace(driveTree());
    const outcome = await read(ws, [scopeRule(ID.direct, false, 'file')], ID.direct);
    expect(outcome).toMatchObject({
      decision: 'ALLOW',
      reasonCode: 'ALLOW_DIRECT',
      sanitizedPayload: { id: ID.direct, path: '', text: 'direct body' },
    });
    expect(names(ws)).toEqual([`get_file_metadata:${ID.direct}`, `read_file_content:${ID.direct}`]);
  });

  it('requires the rule type to match and descendants to be enabled', async () => {
    const ws = createDriveWorkspace(driveTree());
    expectDenied(
      await read(ws, [scopeRule(ID.direct, true, 'folder')], ID.direct),
      'NO_ANCESTOR_MATCH',
      ID.direct,
    );
    expectDenied(
      await read(ws, [scopeRule(ID.flat, false)], ID.flatDoc),
      'NO_ANCESTOR_MATCH',
      ID.flatDoc,
    );
    expectDenied(
      await read(ws, [scopeRule(ID.allowed, false, 'file')], ID.doc),
      'NO_ANCESTOR_MATCH',
      ID.doc,
    );
  });

  it('treats IDs as case-sensitive', async () => {
    const ws = createDriveWorkspace(driveTree());
    const rules = [scopeRule(ID.allowed)];
    expect((await read(ws, rules, ID.doc)).decision).toBe('ALLOW');
    expectDenied(await read(ws, rules, ID.twin), 'NO_ANCESTOR_MATCH', ID.twin);
    expectDenied(
      await read(ws, [scopeRule(ID.allowed.toLowerCase())], ID.doc),
      'NO_ANCESTOR_MATCH',
      ID.doc,
    );
  });

  it('denies folders and trashed items without reading them', async () => {
    const ws = createDriveWorkspace(driveTree());
    const rules = [scopeRule(ID.top)];
    expectDenied(await read(ws, rules, ID.allowed), 'FOLDER_NOT_READABLE', ID.allowed);
    expectDenied(await read(ws, rules, ID.trashed), 'TRASHED', ID.trashed);
    expect(readCalls(ws)).toHaveLength(0);
    ws.update(ID.sub, { trashed: true });
    expectDenied(await read(ws, rules, ID.subDoc), 'ANCESTOR_TRASHED', ID.subDoc);
  });

  it('denies metadata for another ID and malformed metadata', async () => {
    const ws = createDriveWorkspace(driveTree());
    const rules = [scopeRule(ID.allowed)];
    ws.override('get_file_metadata', (args) =>
      args.fileId === ID.doc
        ? { content: [{ type: 'text', text: JSON.stringify(ws.fileRecord(ID.twin)) }] }
        : undefined,
    );
    expectDenied(await read(ws, rules, ID.doc), 'ID_MISMATCH', ID.doc);
    for (const record of [
      { ...ws.fileRecord(ID.doc), fileId: ID.twin },
      { ...ws.fileRecord(ID.doc), parents: [ID.allowed, ID.outside] },
      { ...ws.fileRecord(ID.doc), parentId: ID.allowed, parents: [ID.outside] },
      { ...ws.fileRecord(ID.doc), trashed: 'false' },
      { ...ws.fileRecord(ID.doc), mimeType: undefined },
      { ...ws.fileRecord(ID.doc), shortcutDetails: { targetId: ID.outsideDoc } },
    ]) {
      ws.override('get_file_metadata', (args) =>
        args.fileId === ID.doc
          ? { content: [{ type: 'text', text: JSON.stringify(record) }] }
          : undefined,
      );
      expectDenied(await read(ws, rules, ID.doc), 'UPSTREAM_ERROR', ID.doc);
    }
    ws.override('get_file_metadata', () => ({ content: [{ type: 'text', text: 'not json' }] }));
    expectDenied(await read(ws, rules, ID.doc), 'UPSTREAM_ERROR', ID.doc);
    expect(readCalls(ws)).toHaveLength(0);
  });

  it('denies a cycle proven by the metadata of the approved boundary itself', async () => {
    for (const boundaryParent of ['Allowed', 'DocA', 'Mid']) {
      const ws = createDriveWorkspace([
        { id: 'Allowed', title: 'Allowed', kind: 'folder', parent: boundaryParent },
        { id: 'Mid', title: 'Mid', kind: 'folder', parent: 'Allowed' },
        { id: 'DocA', title: 'Doc', kind: 'file', parent: 'Mid', body: 'private body' },
      ]);
      expectDenied(await read(ws, [scopeRule('Allowed')], 'DocA'), 'CYCLE', 'DocA');
      // The cycle is visible without fetching anything above the boundary.
      expect(ws.calls.filter(({ name }) => name === 'get_file_metadata')).toHaveLength(3);
    }
    const direct = createDriveWorkspace([
      { id: 'Allowed', title: 'Allowed', kind: 'folder', parent: 'Allowed' },
      { id: 'DocA', title: 'Doc', kind: 'file', parent: 'Allowed', body: 'private body' },
    ]);
    expectDenied(await read(direct, [scopeRule('Allowed')], 'DocA'), 'CYCLE', 'DocA');
  });

  it('denies a directly approved file that names itself as its parent', async () => {
    const ws = createDriveWorkspace([
      { id: 'Loop', title: 'Loop', kind: 'file', parent: 'Loop', body: 'private body' },
    ]);
    expectDenied(await read(ws, [scopeRule('Loop', false, 'file')], 'Loop'), 'CYCLE', 'Loop');
    expect(ws.calls.filter(({ name }) => name === 'get_file_metadata')).toHaveLength(1);
  });

  it('denies ancestor cycles, non-folder ancestors and walks beyond the depth limit', async () => {
    const ws = createDriveWorkspace([
      { id: 'CycA', title: 'A', kind: 'folder', parent: 'CycB' },
      { id: 'CycB', title: 'B', kind: 'folder', parent: 'CycA' },
      { id: 'CycDoc', title: 'Doc', kind: 'file', parent: 'CycA' },
      { id: 'Boundary', title: 'Boundary', kind: 'folder' },
      { id: 'FileParent', title: 'File', kind: 'file', parent: 'Boundary' },
      { id: 'Child', title: 'Child', kind: 'file', parent: 'FileParent' },
    ]);
    const rules = [scopeRule('Boundary')];
    expectDenied(await read(ws, rules, 'CycDoc'), 'CYCLE', 'CycDoc');
    expectDenied(await read(ws, rules, 'Child'), 'ANCESTOR_NOT_FOLDER', 'Child');
  });
});

/** A chain Boundary -> L1 -> ... -> L(depth-1) and a file whose walk reaches Boundary in `depth` steps. */
function deepTree(depth: number, prefix = 'L'): DriveNode[] {
  const nodes: DriveNode[] = [{ id: `${prefix}0`, title: `${prefix}0`, kind: 'folder' }];
  for (let level = 1; level < depth; level += 1) {
    nodes.push({
      id: `${prefix}${level}`,
      title: `${prefix}${level}`,
      kind: 'folder',
      parent: `${prefix}${level - 1}`,
    });
  }
  nodes.push({
    id: `${prefix}Doc`,
    title: 'Deep doc',
    kind: 'file',
    parent: `${prefix}${depth - 1}`,
    body: 'deep body',
  });
  return nodes;
}

describe('gdrive_read traversal limits', () => {
  it(`allows exactly ${MAX_DEPTH} parent steps and denies one more`, async () => {
    const ok = createDriveWorkspace(deepTree(MAX_DEPTH));
    expect((await read(ok, [scopeRule('L0')], 'LDoc')).decision).toBe('ALLOW');
    const deep = createDriveWorkspace(deepTree(MAX_DEPTH + 1));
    expectDenied(await read(deep, [scopeRule('L0')], 'LDoc'), 'DEPTH_EXCEEDED', 'LDoc');
    expect(deep.calls.some(({ args }) => args.fileId === 'L0')).toBe(false);
  });

  it(`shares ${MAX_HOPS} metadata calls between a shortcut and its target`, async () => {
    const tree = (targetDepth: number): DriveNode[] => [
      ...deepTree(MAX_DEPTH, 'S'),
      ...deepTree(targetDepth, 'T'),
      {
        id: 'DeepShortcut',
        title: 'Link',
        kind: 'shortcut',
        parent: `S${MAX_DEPTH - 1}`,
        target: 'TDoc',
      },
    ];
    const rules = [scopeRule('S0'), scopeRule('T0')];
    // 1 shortcut + 10 ancestors + 1 target + 8 ancestors = 20 calls.
    const ok = createDriveWorkspace(tree(MAX_HOPS - MAX_DEPTH - 2));
    expect((await read(ok, rules, 'DeepShortcut')).decision).toBe('ALLOW');
    const over = createDriveWorkspace(tree(MAX_HOPS - MAX_DEPTH - 1));
    expectDenied(
      await read(over, rules, 'DeepShortcut'),
      'SHORTCUT_TARGET_HOPS_EXCEEDED',
      'DeepShortcut',
    );
    expect(over.calls.filter(({ name }) => name === 'get_file_metadata')).toHaveLength(MAX_HOPS);
    expect(readCalls(over)).toHaveLength(0);
  });
});

describe('gdrive_read Shared Drive boundaries', () => {
  it.each([{}, { driveId: true }])(
    'allows an item without parentId through an approved shared drive root (%j)',
    async (aliases) => {
      const ws = createDriveWorkspace(driveTree(), { aliases });
      const outcome = await read(ws, [scopeRule(ID.shared)], ID.sdRootDoc);
      expect(outcome).toMatchObject({
        decision: 'ALLOW',
        reasonCode: 'ALLOW_SHARED_DRIVE',
        sanitizedPayload: { id: ID.sdRootDoc, path: 'Team Drive', text: 'shared root body' },
      });
      expect((await read(ws, [scopeRule(ID.shared)], ID.sdSibDoc)).decision).toBe('ALLOW');
    },
  );

  it('never lets shared drive membership bypass an approved subfolder', async () => {
    const ws = createDriveWorkspace(driveTree(), { aliases: { driveId: true } });
    const rules = [scopeRule(ID.sdSub)];
    expect(await read(ws, rules, ID.sdSubDoc)).toMatchObject({
      decision: 'ALLOW',
      reasonCode: 'ALLOW_ANCESTOR',
      sanitizedPayload: { path: 'Team Sub', text: 'team body' },
    });
    expectDenied(await read(ws, rules, ID.sdSibDoc), 'NO_ANCESTOR_MATCH', ID.sdSibDoc);
    ws.reset();
    expectDenied(await read(ws, rules, ID.sdRootDoc), 'NO_ANCESTOR_MATCH', ID.sdRootDoc);
    // Without an approved root there is no fallback lookup of the shared drive itself.
    expect(names(ws).filter((name) => name.startsWith('get_file_metadata'))).toEqual([
      `get_file_metadata:${ID.sdRootDoc}`,
    ]);
  });

  it('does not skip an inaccessible explicit parent', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.revoke(ID.sdSibling);
    expectDenied(
      await read(ws, [scopeRule(ID.shared)], ID.sdSibDoc),
      'ANCESTOR_UPSTREAM_ERROR',
      ID.sdSibDoc,
    );
    expect(ws.calls.some(({ args }) => args.fileId === ID.shared)).toBe(false);
  });

  it('denies conflicting shared drive metadata', async () => {
    const rules = [scopeRule(ID.shared)];
    const conflict = createDriveWorkspace(driveTree());
    conflict.override('get_file_metadata', (args) =>
      args.fileId === ID.sdSubDoc
        ? {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ...conflict.fileRecord(ID.sdSubDoc),
                  driveId: 'OtherDrive',
                }),
              },
            ],
          }
        : undefined,
    );
    expectDenied(await read(conflict, rules, ID.sdSubDoc), 'UPSTREAM_ERROR', ID.sdSubDoc);

    const chain = createDriveWorkspace(driveTree());
    chain.update(ID.sdSub, { sharedDrive: 'OtherDrive' });
    expectDenied(await read(chain, rules, ID.sdSubDoc), 'SHARED_DRIVE_CONFLICT', ID.sdSubDoc);

    const myDrive = createDriveWorkspace(driveTree());
    myDrive.update(ID.sub, { sharedDrive: ID.shared });
    expectDenied(
      await read(myDrive, [scopeRule(ID.allowed)], ID.subDoc),
      'SHARED_DRIVE_CONFLICT',
      ID.subDoc,
    );

    const parentedRoot = createDriveWorkspace(driveTree());
    parentedRoot.update(ID.shared, { parent: ID.root });
    expectDenied(
      await read(parentedRoot, rules, ID.sdRootDoc),
      'SHARED_DRIVE_CONFLICT',
      ID.sdRootDoc,
    );

    const rootMismatch = createDriveWorkspace(driveTree());
    rootMismatch.update(ID.shared, { sharedDrive: 'OtherDrive' });
    expectDenied(
      await read(rootMismatch, rules, ID.sdRootDoc),
      'SHARED_DRIVE_CONFLICT',
      ID.sdRootDoc,
    );
  });

  it('denies a shared drive root that reports a parent, even through an explicit parent', async () => {
    const tree = (omitParent: boolean): DriveNode[] => [
      { id: 'Other', title: 'Other', kind: 'folder' },
      { id: 'Allowed', title: 'Allowed', kind: 'folder', parent: 'Other', sharedDrive: 'Allowed' },
      {
        id: 'DocA',
        title: 'Doc',
        kind: 'file',
        parent: 'Allowed',
        omitParent,
        sharedDrive: 'Allowed',
        body: 'private body',
      },
      { id: 'Inner', title: 'Inner', kind: 'folder', parent: 'Allowed', sharedDrive: 'Allowed' },
      {
        id: 'InnerDoc',
        title: 'Inner doc',
        kind: 'file',
        parent: 'Inner',
        sharedDrive: 'Allowed',
        body: 'private body',
      },
    ];
    const rules = [scopeRule('Allowed')];
    for (const omitParent of [false, true]) {
      const ws = createDriveWorkspace(tree(omitParent));
      expectDenied(await read(ws, rules, 'DocA'), 'SHARED_DRIVE_CONFLICT', 'DocA');
      expectDenied(await read(ws, rules, 'InnerDoc'), 'SHARED_DRIVE_CONFLICT', 'InnerDoc');
      expect(ws.calls.some(({ args }) => args.fileId === 'Other')).toBe(false);
    }
    // A shared drive root may not be the item itself while it reports a parent.
    const self = createDriveWorkspace([
      { id: 'Other', title: 'Other', kind: 'folder' },
      {
        id: 'SelfRoot',
        title: 'Self',
        kind: 'file',
        parent: 'Other',
        sharedDrive: 'SelfRoot',
        body: 'private body',
      },
    ]);
    expectDenied(
      await read(self, [scopeRule('Other')], 'SelfRoot'),
      'SHARED_DRIVE_CONFLICT',
      'SelfRoot',
    );
  });

  it.each([{}, { driveId: true }])(
    'denies an explicit parent named as the shared drive that omits its drive ID but reports a parent (%j)',
    async (aliases) => {
      const tree: DriveNode[] = [
        { id: 'Above', title: 'Above', kind: 'folder' },
        { id: 'FakeRoot', title: 'Fake root', kind: 'folder', parent: 'Above' },
        { id: 'Mid', title: 'Mid', kind: 'folder', parent: 'FakeRoot', sharedDrive: 'FakeRoot' },
        {
          id: 'DocS',
          title: 'Doc',
          kind: 'file',
          parent: 'FakeRoot',
          sharedDrive: 'FakeRoot',
          body: 'private body',
        },
        {
          id: 'DocM',
          title: 'Doc',
          kind: 'file',
          parent: 'Mid',
          sharedDrive: 'FakeRoot',
          body: 'private body',
        },
      ];
      const ws = createDriveWorkspace(tree, { aliases });
      const rules = [scopeRule('FakeRoot')];
      expectDenied(await read(ws, rules, 'DocS'), 'SHARED_DRIVE_CONFLICT', 'DocS');
      expectDenied(await read(ws, rules, 'DocM'), 'SHARED_DRIVE_CONFLICT', 'DocM');
      expect(ws.calls.some(({ args }) => args.fileId === 'Above')).toBe(false);
    },
  );

  it.each([{}, { driveId: true }])(
    'allows a parentless shared drive root that omits its own drive ID (%j)',
    async (aliases) => {
      const ws = createDriveWorkspace(
        [
          { id: 'PlainRoot', title: 'Plain root', kind: 'folder' },
          {
            id: 'RootDoc',
            title: 'Doc',
            kind: 'file',
            parent: 'PlainRoot',
            omitParent: true,
            sharedDrive: 'PlainRoot',
            body: 'root body',
          },
          {
            id: 'ChildDoc',
            title: 'Doc',
            kind: 'file',
            parent: 'PlainRoot',
            sharedDrive: 'PlainRoot',
            body: 'child body',
          },
        ],
        { aliases },
      );
      const rules = [scopeRule('PlainRoot')];
      expect(await read(ws, rules, 'RootDoc')).toMatchObject({
        decision: 'ALLOW',
        reasonCode: 'ALLOW_SHARED_DRIVE',
        sanitizedPayload: { text: 'root body' },
      });
      expect(await read(ws, rules, 'ChildDoc')).toMatchObject({
        decision: 'ALLOW',
        reasonCode: 'ALLOW_ANCESTOR',
        sanitizedPayload: { text: 'child body' },
      });
    },
  );

  it.each([{}, { driveId: true }])(
    'denies a shortcut or shortcut target claiming its own ID as shared drive as SHARED_DRIVE_CONFLICT (%j)',
    async (aliases) => {
      const direct = createDriveWorkspace(
        [
          { id: 'DocA', title: 'Self', kind: 'shortcut', sharedDrive: 'DocA', target: 'DocX' },
          { id: 'DocX', title: 'Target', kind: 'file', body: 'private body' },
        ],
        { aliases },
      );
      expectDenied(
        await read(direct, [scopeRule('DocA', false, 'file')], 'DocA'),
        'SHARED_DRIVE_CONFLICT',
        'DocA',
      );
      expect(direct.calls).toHaveLength(1);

      const target = createDriveWorkspace(
        [
          { id: 'Folder', title: 'Folder', kind: 'folder' },
          { id: 'Link', title: 'Link', kind: 'shortcut', parent: 'Folder', target: 'SelfTarget' },
          {
            id: 'SelfTarget',
            title: 'Target',
            kind: 'file',
            sharedDrive: 'SelfTarget',
            body: 'private body',
          },
        ],
        { aliases },
      );
      const rules = [scopeRule('Folder'), scopeRule('SelfTarget', false, 'file')];
      expectDenied(await read(target, rules, 'Link'), 'SHARED_DRIVE_CONFLICT', 'Link');
      expect(target.calls.some(({ name }) => name === 'read_file_content')).toBe(false);
    },
  );

  it.each([{}, { driveId: true }])(
    'denies a regular file claiming its own ID as shared drive, even on a direct rule (%j)',
    async (aliases) => {
      for (const rule of [scopeRule('SelfDrive', false, 'file'), scopeRule('SelfDrive')]) {
        const ws = createDriveWorkspace(
          [
            {
              id: 'SelfDrive',
              title: 'Self',
              kind: 'file',
              sharedDrive: 'SelfDrive',
              body: 'private body',
            },
          ],
          { aliases },
        );
        expectDenied(await read(ws, [rule], 'SelfDrive'), 'SHARED_DRIVE_CONFLICT', 'SelfDrive');
        expect(ws.calls.filter(({ name }) => name === 'get_file_metadata')).toHaveLength(1);
      }
    },
  );
});

describe('gdrive_read shortcuts', () => {
  const rules = [scopeRule(ID.allowed)];

  it('reads an in-scope shortcut target only after proving both shortcut and target', async () => {
    const ws = createDriveWorkspace(driveTree());
    expect(await read(ws, rules, ID.shortIn)).toEqual({
      decision: 'ALLOW',
      targetId: ID.shortIn,
      reasonCode: 'ALLOW_SHORTCUT',
      sanitizedPayload: {
        id: ID.subDoc,
        type: 'file',
        mimeType: DOC,
        title: 'Paper draft',
        url: `https://drive.google.com/file/d/${ID.subDoc}/view`,
        path: 'Projects / Research',
        text: 'paper body',
        textFormattingNotSupported: false,
      },
    });
    expect(names(ws)).toEqual([
      `get_file_metadata:${ID.shortIn}`,
      `get_file_metadata:${ID.allowed}`,
      `get_file_metadata:${ID.subDoc}`,
      `get_file_metadata:${ID.sub}`,
      `get_file_metadata:${ID.allowed}`,
      `read_file_content:${ID.subDoc}`,
    ]);
  });

  it('blocks an in-scope shortcut to an outside file or folder', async () => {
    const ws = createDriveWorkspace(driveTree());
    expectDenied(
      await read(ws, rules, ID.shortOut),
      'SHORTCUT_TARGET_NO_ANCESTOR_MATCH',
      ID.shortOut,
    );
    ws.update(ID.shortOut, { target: ID.outside });
    expectDenied(await read(ws, rules, ID.shortOut), 'SHORTCUT_TARGET_FOLDER', ID.shortOut);
    ws.update(ID.shortOut, { target: ID.sub });
    expectDenied(await read(ws, rules, ID.shortOut), 'SHORTCUT_TARGET_FOLDER', ID.shortOut);
    expect(readCalls(ws)).toHaveLength(0);
  });

  it('blocks an outside shortcut to an in-scope target', async () => {
    const ws = createDriveWorkspace(driveTree());
    expectDenied(await read(ws, rules, ID.shortToIn), 'SHORTCUT_NO_ANCESTOR_MATCH', ID.shortToIn);
    expect(ws.calls.some(({ args }) => args.fileId === ID.doc)).toBe(false);
  });

  it('reflects target moves out of scope and back', async () => {
    const ws = createDriveWorkspace(driveTree());
    expect((await read(ws, rules, ID.shortIn)).decision).toBe('ALLOW');
    ws.update(ID.subDoc, { parent: ID.outside });
    expectDenied(
      await read(ws, rules, ID.shortIn),
      'SHORTCUT_TARGET_NO_ANCESTOR_MATCH',
      ID.shortIn,
    );
    ws.update(ID.subDoc, { parent: ID.sub });
    expect((await read(ws, rules, ID.shortIn)).decision).toBe('ALLOW');
    ws.revoke(ID.subDoc);
    expectDenied(await read(ws, rules, ID.shortIn), 'SHORTCUT_TARGET_UPSTREAM_ERROR', ID.shortIn);
    ws.restore(ID.subDoc);
    ws.update(ID.subDoc, { trashed: true });
    expectDenied(await read(ws, rules, ID.shortIn), 'SHORTCUT_TARGET_TRASHED', ID.shortIn);
  });

  it('accepts targetFileId and denies conflicting or missing target IDs', async () => {
    const ws = createDriveWorkspace(driveTree(), { aliases: { targetFileId: true } });
    expect((await read(ws, rules, ID.shortIn)).decision).toBe('ALLOW');
    ws.update(ID.shortIn, { target: undefined });
    expectDenied(await read(ws, rules, ID.shortIn), 'SHORTCUT_TARGET_MISSING', ID.shortIn);
    ws.override('get_file_metadata', (args) =>
      args.fileId === ID.shortIn
        ? {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ...ws.fileRecord(ID.shortIn),
                  shortcutDetails: { targetId: ID.subDoc, targetFileId: ID.outsideDoc },
                }),
              },
            ],
          }
        : undefined,
    );
    expectDenied(await read(ws, rules, ID.shortIn), 'UPSTREAM_ERROR', ID.shortIn);
    expect(readCalls(ws).map(({ args }) => args.fileId)).toEqual([ID.subDoc]);
  });

  it('denies chained, self-referencing and cyclic shortcuts', async () => {
    const ws = createDriveWorkspace([
      ...driveTree(),
      { id: 'Chain', title: 'Chain', kind: 'shortcut', parent: ID.allowed, target: ID.shortIn },
      { id: 'Self', title: 'Self', kind: 'shortcut', parent: ID.allowed, target: 'Self' },
      { id: 'CycleA', title: 'A', kind: 'shortcut', parent: ID.allowed, target: 'CycleB' },
      { id: 'CycleB', title: 'B', kind: 'shortcut', parent: ID.allowed, target: 'CycleA' },
    ]);
    expectDenied(await read(ws, rules, 'Chain'), 'SHORTCUT_CHAIN', 'Chain');
    expectDenied(await read(ws, rules, 'Self'), 'SHORTCUT_CYCLE', 'Self');
    expectDenied(await read(ws, rules, 'CycleA'), 'SHORTCUT_CHAIN', 'CycleA');
    expect(readCalls(ws)).toHaveLength(0);
    expect(JSON.stringify(ws.calls)).not.toContain(SECRET.shortcutBody);
  });
});

describe('gdrive_read speculative failures', () => {
  it('discards a speculative body when access is denied', async () => {
    const ws = createDriveWorkspace(driveTree());
    const outcome = await read(ws, [scopeRule(ID.allowed)], ID.outsideDoc);
    expectDenied(outcome, 'NO_ANCESTOR_MATCH', ID.outsideDoc);
    expect(readCalls(ws)).toHaveLength(1);
    expect(JSON.stringify(outcome)).not.toContain('SALARY-SECRET');
  });

  it('handles an early speculative rejection on denial and on allow', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('read_file_content', () => {
      throw new Error(SECRET.upstreamError);
    });
    expectDenied(
      await read(ws, [scopeRule(ID.allowed)], ID.outsideDoc),
      'NO_ANCESTOR_MATCH',
      ID.outsideDoc,
    );
    expectDenied(await read(ws, [scopeRule(ID.allowed)], ID.doc), 'READ_FAILED', ID.doc);
  });

  it('handles a late speculative rejection after a denial', async () => {
    const ws = createDriveWorkspace(driveTree());
    const body = ws.hold(({ name }) => name === 'read_file_content');
    const outcome = await read(ws, [scopeRule(ID.allowed)], ID.outsideDoc);
    expectDenied(outcome, 'NO_ANCESTOR_MATCH', ID.outsideDoc);
    body.reject(new Error(SECRET.upstreamError));
    await flush();
  });

  it('waits for a slow body on allow and denies a late rejection', async () => {
    const ws = createDriveWorkspace(driveTree());
    const body = ws.hold(({ name }) => name === 'read_file_content');
    const pending = read(ws, [scopeRule(ID.allowed)], ID.doc);
    await body.reached;
    await flush();
    body.reject(new Error(SECRET.upstreamError));
    expectDenied(await pending, 'READ_FAILED', ID.doc);
  });

  it.each([
    ['an MCP error', { content: [{ type: 'text', text: '{"fileContent":"x"}' }], isError: true }],
    ['invalid JSON', { content: [{ type: 'text', text: 'plain body' }] }],
    ['no text block', { content: [] }],
    ['a non-string body', { structuredContent: { fileContent: { text: 'x' } } }],
    ['no body field', { structuredContent: { commentThreads: [{ content: 'x' }] } }],
    ['another fileId', { structuredContent: { fileContent: 'x', fileId: ID.outsideDoc } }],
    [
      'a non-boolean formatting flag',
      { structuredContent: { fileContent: 'x', textFormattingNotSupported: 'yes' } },
    ],
    ['a non-object structuredContent', { structuredContent: 'x' }],
  ])('denies a read result with %s', async (_, result) => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('read_file_content', () => result);
    expectDenied(await read(ws, [scopeRule(ID.allowed)], ID.doc), 'READ_FAILED', ID.doc);
  });
});
