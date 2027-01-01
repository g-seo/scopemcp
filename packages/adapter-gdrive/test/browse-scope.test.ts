import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { describe, expect, it } from 'vitest';
import {
  createDriveWorkspace,
  DOC,
  driveTree,
  FOLDER,
  ID,
  SHORTCUT,
} from './support/drive-workspace.js';

const browse = (ws: ReturnType<typeof createDriveWorkspace>, url: unknown) =>
  gdriveAdapter.browseScope(ws.invoker(), { url } as { url: string });

const folderNode = (resourceId: string, title: string) => ({
  resourceId,
  resourceType: 'folder',
  title,
  hasChildren: true,
});
const fileNode = (resourceId: string, title: string) => ({
  resourceId,
  resourceType: 'file',
  title,
  hasChildren: false,
});

describe('Google Drive scope browsing', () => {
  it.each([
    ID.allowed,
    `https://drive.google.com/drive/folders/${ID.allowed}`,
    `https://drive.google.com/drive/u/2/folders/${ID.allowed}?usp=sharing`,
    `https://drive.google.com/open?id=${ID.allowed}`,
  ])('lists direct non-trashed, non-shortcut children of %s', async (url) => {
    const ws = createDriveWorkspace(driveTree());
    expect(await browse(ws, url)).toEqual({
      root: folderNode(ID.allowed, 'Projects'),
      children: [folderNode(ID.sub, 'Research'), fileNode(ID.doc, 'Plan')],
    });
    expect(ws.calls).toEqual([
      { name: 'get_file_metadata', args: { fileId: ID.allowed } },
      {
        name: 'search_files',
        args: {
          query: `parentId = '${ID.allowed}' and trashed = false`,
          excludeContentSnippets: true,
        },
      },
    ]);
  });

  it.each([
    [`https://docs.google.com/document/d/${ID.doc}/edit`, ID.doc, 'Plan'],
    [`https://docs.google.com/spreadsheets/u/0/d/${ID.twin}/edit#gid=0`, ID.twin, 'Plan twin'],
    [`https://docs.google.com/presentation/d/${ID.subDoc}/edit`, ID.subDoc, 'Paper draft'],
    [`https://drive.google.com/file/d/${ID.direct}/view`, ID.direct, 'Direct plan'],
    [ID.twin, ID.twin, 'Plan twin'],
    [ID.doc, ID.doc, 'Plan'],
  ])('returns a file %s as a leaf with its exact-case ID', async (url, id, title) => {
    const ws = createDriveWorkspace(driveTree());
    expect(await browse(ws, url)).toEqual({ root: fileNode(id, title), children: [] });
    expect(ws.calls).toEqual([{ name: 'get_file_metadata', args: { fileId: id } }]);
  });

  it.each([
    'root',
    'https://drive.google.com/drive/my-drive',
    'https://drive.google.com/drive/u/1/my-drive',
  ])('resolves %s to the concrete My Drive root folder ID', async (url) => {
    const ws = createDriveWorkspace(driveTree(), { rootId: ID.root });
    const result = await browse(ws, url);
    expect(result).toEqual({
      root: folderNode(ID.root, 'My Drive'),
      children: [folderNode(ID.top, 'Secret Top'), folderNode(ID.outside, 'Private')],
    });
    expect(JSON.stringify(result)).not.toContain(':"root"');
    expect(ws.calls[0]).toEqual({ name: 'get_file_metadata', args: { fileId: 'root' } });
    expect(ws.calls[1]?.args.query).toBe(`parentId = '${ID.root}' and trashed = false`);
  });

  it.each([
    ['returns the alias itself', { id: 'root', title: 'My Drive', mimeType: FOLDER }],
    ['returns no ID', { title: 'My Drive', mimeType: FOLDER }],
    ['returns a file', { id: 'SomeFile', title: 'My Drive', mimeType: DOC }],
    ['returns a malformed ID', { id: 'bad id', title: 'My Drive', mimeType: FOLDER }],
  ])('rejects root when the upstream %s', async (_, record) => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('get_file_metadata', () => ({
      content: [{ type: 'text', text: JSON.stringify(record) }],
    }));
    await expect(browse(ws, 'root')).rejects.toThrow('INVALID_SCOPE_INPUT');
    expect(ws.calls.map(({ name }) => name)).toEqual(['get_file_metadata']);
  });

  it('rejects root when it cannot be fetched', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('get_file_metadata', () => {
      throw new Error('network');
    });
    await expect(browse(ws, 'root')).rejects.toThrow('INVALID_SCOPE_INPUT');
  });

  it.each([
    ['a trashed file', ID.trashed],
    ['a shortcut to an outside file', `https://drive.google.com/file/d/${ID.shortOut}/view`],
    ['a shortcut to an inside file', ID.shortIn],
  ])('rejects %s', async (_, url) => {
    const ws = createDriveWorkspace(driveTree());
    await expect(browse(ws, url)).rejects.toThrow('INVALID_SCOPE_INPUT');
    expect(ws.calls.map(({ name }) => name)).toEqual(['get_file_metadata']);
  });

  it('rejects a trashed folder', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.update(ID.allowed, { trashed: true });
    await expect(browse(ws, ID.allowed)).rejects.toThrow('INVALID_SCOPE_INPUT');
  });

  it('rejects metadata for another ID, including a case variant', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('get_file_metadata', () => ({
      content: [{ type: 'text', text: JSON.stringify(ws.fileRecord(ID.twin)) }],
    }));
    await expect(browse(ws, ID.doc)).rejects.toThrow('INVALID_SCOPE_INPUT');
  });

  it.each([
    {},
    { url: 42 },
    { url: '' },
    { url: `https://evil.example/drive/folders/${ID.allowed}` },
    { url: `https://drive.google.com/open?id=${ID.allowed}&id=${ID.outside}` },
    { url: `https://drive.google.com/drive/folders/${'x'.repeat(2048)}` },
    { url: 'not a drive id' },
  ])('rejects invalid input %j without contacting the upstream', async (input) => {
    const ws = createDriveWorkspace(driveTree());
    await expect(gdriveAdapter.browseScope(ws.invoker(), input)).rejects.toThrow(
      'INVALID_SCOPE_INPUT',
    );
    expect(ws.calls).toHaveLength(0);
  });

  it('normalizes upstream failures without exposing their messages', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.revoke(ID.allowed);
    await expect(browse(ws, ID.allowed)).rejects.toThrow(/^GDRIVE_SCOPE_UNAVAILABLE$/);

    const network = createDriveWorkspace(driveTree());
    network.override('get_file_metadata', () => {
      throw new Error('UPSTREAM-ERROR-SECRET');
    });
    await expect(browse(network, ID.allowed)).rejects.toThrow(/^GDRIVE_SCOPE_UNAVAILABLE$/);

    const listing = createDriveWorkspace(driveTree());
    listing.override('search_files', () => {
      throw new Error('UPSTREAM-ERROR-SECRET');
    });
    await expect(browse(listing, ID.allowed)).rejects.toThrow(/^GDRIVE_SCOPE_UNAVAILABLE$/);
  });

  it('follows page tokens and drops duplicates, malformed, unrelated and nested entries', async () => {
    const ws = createDriveWorkspace(driveTree(), { pageSize: 2 });
    ws.extraHits.push(
      ws.fileRecord(ID.doc),
      ws.fileRecord(ID.subDoc),
      ws.fileRecord(ID.outsideDoc),
      ws.fileRecord(ID.allowed),
      { ...ws.fileRecord(ID.sub), id: 'NewChild', title: 'x'.repeat(300), trashed: true },
      { ...ws.fileRecord(ID.doc), id: 'Conflict', fileId: 'Other' },
      { id: 'NoMime', title: 'No mime', parentId: ID.allowed },
      { ...ws.fileRecord(ID.doc), id: 'LongTitle', title: ` ${'t'.repeat(300)} ` },
      'not an object',
    );
    const result = await browse(ws, ID.allowed);
    expect(result.children).toEqual([
      folderNode(ID.sub, 'Research'),
      fileNode(ID.doc, 'Plan'),
      fileNode('LongTitle', 't'.repeat(200)),
    ]);
    const pages = ws.calls.filter(({ name }) => name === 'search_files');
    expect(pages.map(({ args }) => args.pageToken)).toEqual([
      undefined,
      'page-2',
      'page-4',
      'page-6',
      'page-8',
      'page-10',
      'page-12',
    ]);
  });

  it('stops on a repeated page token', async () => {
    const ws = createDriveWorkspace(driveTree());
    ws.override('search_files', () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({ files: [ws.fileRecord(ID.doc)], nextPageToken: 'same' }),
        },
      ],
    }));
    const result = await browse(ws, ID.allowed);
    expect(result.children).toEqual([fileNode(ID.doc, 'Plan')]);
    expect(ws.calls.filter(({ name }) => name === 'search_files')).toHaveLength(2);
  });

  it('derives hasChildren of the browsed folder from its returned children', async () => {
    const ws = createDriveWorkspace(driveTree());
    expect(await browse(ws, ID.sub)).toEqual({
      root: { resourceId: ID.sub, resourceType: 'folder', title: 'Research', hasChildren: true },
      children: [fileNode(ID.subDoc, 'Paper draft')],
    });
    ws.update(ID.subDoc, { trashed: true });
    expect(await browse(ws, ID.sub)).toEqual({
      root: { resourceId: ID.sub, resourceType: 'folder', title: 'Research', hasChildren: false },
      children: [],
    });
  });

  it('lists a shared drive root, including items that omit parentId', async () => {
    const ws = createDriveWorkspace(driveTree(), { aliases: { driveId: true } });
    expect(await browse(ws, `https://drive.google.com/drive/folders/${ID.shared}`)).toEqual({
      root: folderNode(ID.shared, 'Team Drive'),
      children: [
        folderNode(ID.sdSub, 'Team Sub'),
        folderNode(ID.sdSibling, 'Team Sibling'),
        fileNode(ID.sdRootDoc, 'Root plan'),
      ],
    });
  });

  it.each([{}, { driveId: true }])(
    'lists parentless children of a parentless shared drive root that omits its own drive ID (%j)',
    async (aliases) => {
      const ws = createDriveWorkspace(driveTree(), { aliases });
      ws.update(ID.shared, { sharedDrive: undefined });
      const driveKey = 'driveId' in aliases ? 'driveId' : 'sharedDriveId';
      ws.extraHits.push(
        { id: 'OtherDriveDoc', title: 'Other drive', mimeType: DOC, [driveKey]: 'OtherDrive' },
        { id: 'NoDriveDoc', title: 'No drive', mimeType: DOC },
        {
          id: 'OtherParentDoc',
          title: 'Other parent',
          mimeType: DOC,
          parentId: ID.sdSub,
          [driveKey]: ID.shared,
        },
        ws.fileRecord(ID.sdSubDoc),
        {
          id: 'TrashedRootDoc',
          title: 'Trashed',
          mimeType: DOC,
          trashed: true,
          [driveKey]: ID.shared,
        },
        {
          id: 'ShortcutRootDoc',
          title: 'Link',
          mimeType: SHORTCUT,
          shortcutDetails: { targetId: ID.doc },
          [driveKey]: ID.shared,
        },
      );
      expect(await browse(ws, ID.shared)).toEqual({
        root: folderNode(ID.shared, 'Team Drive'),
        children: [
          folderNode(ID.sdSub, 'Team Sub'),
          folderNode(ID.sdSibling, 'Team Sibling'),
          fileNode(ID.sdRootDoc, 'Root plan'),
        ],
      });
    },
  );

  it('does not give parentless children to a parented folder or one reporting another drive', async () => {
    const parented = createDriveWorkspace(driveTree());
    parented.extraHits.push({
      id: 'Stray',
      title: 'Stray',
      mimeType: DOC,
      sharedDriveId: ID.sdSub,
    });
    expect((await browse(parented, ID.sdSub)).children).toEqual([
      fileNode(ID.sdSubDoc, 'Team plan'),
    ]);

    const otherDrive = createDriveWorkspace(driveTree());
    otherDrive.update(ID.shared, { sharedDrive: 'OtherDrive' });
    expect((await browse(otherDrive, ID.shared)).children).toEqual([
      folderNode(ID.sdSub, 'Team Sub'),
      folderNode(ID.sdSibling, 'Team Sibling'),
    ]);
  });

  it('accepts structuredContent and defensive field aliases', async () => {
    const ws = createDriveWorkspace(driveTree(), {
      envelope: 'structured',
      aliases: { parents: true, name: true, fileId: true },
    });
    expect(await browse(ws, ID.allowed)).toEqual({
      root: folderNode(ID.allowed, 'Projects'),
      children: [folderNode(ID.sub, 'Research'), fileNode(ID.doc, 'Plan')],
    });
  });
});

it('pushes down escaped title search and emits only concrete, live file and folder nodes', async () => {
  const ws = createDriveWorkspace(driveTree());
  const query = "Q'u\\ote";
  ws.update(ID.doc, { title: `${query}\n${'t'.repeat(300)}` });
  ws.update(ID.allowed, { title: `${query} Projects` });
  ws.update(ID.shortIn, { title: `${query} Shortcut` });
  ws.update(ID.trashed, { title: `${query} Trash` });
  ws.extraHits.push(ws.fileRecord(ID.doc), ws.fileRecord(ID.trashed), {
    id: 'root',
    title: query,
    mimeType: FOLDER,
  });
  expect(await gdriveAdapter.searchScope(ws.invoker(), { query: ` ${query} ` })).toEqual({
    results: [
      folderNode(ID.allowed, `${query} Projects`),
      fileNode(ID.doc, `${query} ${'t'.repeat(192)}`),
    ],
  });
  expect(ws.calls).toEqual([
    {
      name: 'search_files',
      args: {
        query: String.raw`name contains 'Q\'u\\ote' and trashed = false`,
        excludeContentSnippets: true,
      },
    },
  ]);
  await expect(gdriveAdapter.searchScope(ws.invoker(), { query: ' ' })).rejects.toThrow(
    'INVALID_SCOPE_INPUT',
  );
  expect(ws.calls).toHaveLength(1);
});

it('caps Drive search results and uses only the first page', async () => {
  const ws = createDriveWorkspace(driveTree(), { pageSize: 51 });
  ws.extraHits.push(
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `ConcreteId${i}`,
      title: 'Find me',
      mimeType: DOC,
      owner: 'Private owner',
    })),
  );
  const { results } = await gdriveAdapter.searchScope(ws.invoker(), { query: 'Find' });
  expect(results).toHaveLength(50);
  expect(results.at(-1)).toEqual(fileNode('ConcreteId49', 'Find me'));
  expect(ws.calls).toHaveLength(1);
  expect(JSON.stringify(results)).not.toContain('Private owner');
});
