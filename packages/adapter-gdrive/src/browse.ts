import {
  type JsonObject,
  type ScopedUpstreamInvoker,
  type ScopeNode,
  scopeSearchQuery,
  scopeSearchTitle,
} from '@scopemcp/adapter-sdk';
import {
  type DriveItem,
  isConcreteDriveId,
  normalizeFile,
  object,
  parseDriveId,
  parseDriveResult,
  parseSearchResult,
  ROOT_ALIAS,
} from './drive-format.js';

import { escapeDriveLiteral } from './tools.js';

const MAX_PAGES = 10;

function invalid(): never {
  throw new Error('INVALID_SCOPE_INPUT');
}

function unavailable(): never {
  throw new Error('GDRIVE_SCOPE_UNAVAILABLE');
}

function node(item: DriveItem, hasChildren: boolean): ScopeNode {
  return {
    resourceId: item.id,
    resourceType: item.kind,
    title: item.title.slice(0, 200),
    hasChildren,
  };
}

async function directChildren(upstream: ScopedUpstreamInvoker, folder: DriveItem) {
  const folderId = folder.id;
  // Items at a shared drive root may omit parentId, but still carry the shared drive ID. Only a
  // parentless folder that reports no other drive can be that root, even if it omits its own ID.
  const isSharedRoot =
    folder.parentId === null &&
    (folder.sharedDriveId === null || folder.sharedDriveId === folderId);
  const children = new Map<string, ScopeNode>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args: JsonObject = {
      query: `parentId = '${folderId}' and trashed = false`,
      excludeContentSnippets: true,
    };
    if (pageToken) args.pageToken = pageToken;
    let result: ReturnType<typeof parseSearchResult>;
    try {
      result = parseSearchResult(await upstream.invoke('search_files', args));
    } catch {
      unavailable();
    }
    for (const entry of result.files) {
      const record = object(entry);
      if (!record) continue;
      let child: DriveItem;
      try {
        child = normalizeFile(record);
      } catch {
        continue;
      }
      if (
        child.id === folderId ||
        children.has(child.id) ||
        child.trashed ||
        child.kind === 'shortcut' ||
        !(
          child.parentId === folderId ||
          (isSharedRoot && child.parentId === null && child.sharedDriveId === folderId)
        )
      )
        continue;
      children.set(child.id, node(child, child.kind === 'folder'));
    }
    pageToken = result.nextPageToken;
    if (!pageToken || seenTokens.has(pageToken)) break;
    seenTokens.add(pageToken);
  }
  return [...children.values()];
}

/** Resolves a Drive URL or ID to a concrete file or folder and its direct children. */
export async function browseDriveScope(upstream: ScopedUpstreamInvoker, input: JsonObject) {
  const { url } = input;
  if (typeof url !== 'string' || url.length > 2048) invalid();
  const id = parseDriveId(url);
  if (!id) invalid();
  const resolvingRoot = id === ROOT_ALIAS;

  let record: JsonObject;
  try {
    record = parseDriveResult(await upstream.invoke('get_file_metadata', { fileId: id }));
  } catch {
    // An unresolvable root is invalid input. Other failures do not reveal upstream messages.
    if (resolvingRoot) invalid();
    unavailable();
  }
  let item: DriveItem;
  try {
    item = normalizeFile(record);
  } catch {
    invalid();
  }
  if (resolvingRoot) {
    if (!isConcreteDriveId(item.id) || item.kind !== 'folder') invalid();
  } else if (item.id !== id) {
    invalid();
  }
  if (item.trashed || item.kind === 'shortcut') invalid();

  if (item.kind === 'file') return { root: node(item, false), children: [] };
  const children = await directChildren(upstream, item);
  return { root: node(item, children.length > 0), children };
}

export async function searchDriveScope(upstream: ScopedUpstreamInvoker, input: JsonObject) {
  const query = scopeSearchQuery(input.query);
  const escaped = escapeDriveLiteral(query);
  const { files } = parseSearchResult(
    await upstream.invoke('search_files', {
      query: `name contains '${escaped}' and trashed = false`,
      excludeContentSnippets: true,
    }),
  );

  const results = new Map<string, ScopeNode>();
  for (const entry of files) {
    const record = object(entry);
    if (!record) continue;
    let item: DriveItem;
    try {
      item = normalizeFile(record);
    } catch {
      continue;
    }
    if (
      item.trashed ||
      item.kind === 'shortcut' ||
      !isConcreteDriveId(item.id) ||
      results.has(item.id)
    )
      continue;
    results.set(item.id, {
      ...node(item, item.kind === 'folder'),
      title: scopeSearchTitle(item.title),
    });
    if (results.size === 50) break;
  }
  return { results: [...results.values()] };
}
