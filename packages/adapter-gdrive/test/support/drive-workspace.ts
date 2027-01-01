import type { ExecuteToolParams, JsonObject, ScopeRule } from '@scopemcp/adapter-sdk';
import { gdriveAdapter } from '../../src/index.js';

export const FOLDER = 'application/vnd.google-apps.folder';
export const SHORTCUT = 'application/vnd.google-apps.shortcut';
export const DOC = 'application/vnd.google-apps.document';

export interface DriveNode {
  id: string;
  title: string;
  kind: 'file' | 'folder' | 'shortcut';
  mimeType?: string;
  parent?: string;
  /** Leave parentId out of the metadata, as Drive may do for items at a shared drive root. */
  omitParent?: boolean;
  sharedDrive?: string;
  trashed?: boolean;
  target?: string;
  body?: string;
  comments?: string;
  owner?: string;
  textFormattingNotSupported?: boolean;
}

/** Field variants that Drive MCP responses may use instead of the published names. */
export interface Aliases {
  parents?: boolean;
  driveId?: boolean;
  name?: boolean;
  fileId?: boolean;
  targetFileId?: boolean;
  body?: 'textContent' | 'content';
}

export interface WorkspaceOptions {
  rootId?: string;
  envelope?: 'text' | 'structured';
  aliases?: Aliases;
  pageSize?: number;
  delayMs?: number;
}

type Call = { name: string; args: JsonObject };
type Override = (args: JsonObject) => unknown;

interface Hold {
  match: (call: Call) => boolean;
  promise: Promise<void>;
  release: () => void;
  reject: (error: Error) => void;
  reached: Promise<void>;
  arrive: () => void;
  used: boolean;
}

export const SECRET = {
  owner: 'OWNER-SECRET',
  rawPath: 'RAW-PATH-SECRET',
  comment: 'COMMENT-SECRET',
  upstreamError: 'UPSTREAM-ERROR-SECRET',
  shortcutBody: 'SHORTCUT-BODY-SECRET',
} as const;

export function scopeRule(
  resourceId: string,
  includeDescendants = true,
  resourceType: 'file' | 'folder' = 'folder',
): ScopeRule {
  return {
    id: `rule-${resourceId}`,
    adapterId: 'gdrive',
    selectorType: 'hierarchy',
    actions: ['read'],
    selector: { resourceId, resourceType, includeDescendants },
    sessionId: 'session-1',
    displayLabel: resourceId,
  };
}

const SEARCH_ANCESTORS =
  /^'([A-Za-z0-9_-]+)' in ancestors and trashed = false and fullText contains '((?:\\.|[^'\\])*)'$/;
const NAME_CONTAINS = /^name contains '((?:[^'\\]|\\.)*)' and trashed = false$/;
const LIST_CHILDREN = /^parentId = '([A-Za-z0-9_-]+)' and trashed = false$/;

export function createDriveWorkspace(input: DriveNode[], options: WorkspaceOptions = {}) {
  const nodes = new Map(input.map((node) => [node.id, { ...node }]));
  const rootId = options.rootId ?? input.find((node) => node.kind === 'folder')?.id;
  const aliases: Aliases = { ...options.aliases };
  const revoked = new Set<string>();
  const overrides = new Map<string, Override>();
  const holds: Hold[] = [];
  /** Extra entries appended to every search_files page. */
  const extraHits: unknown[] = [];
  const calls: Call[] = [];
  const events: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const envelope = (value: JsonObject, isError = false) =>
    options.envelope === 'structured' && !isError
      ? { content: [{ type: 'text', text: 'see structuredContent' }], structuredContent: value }
      : { content: [{ type: 'text', text: JSON.stringify(value) }], isError };
  const failure = () =>
    envelope({ error: { code: 404, message: `File not found. ${SECRET.upstreamError}` } }, true);

  function ancestors(node: DriveNode): DriveNode[] {
    const result: DriveNode[] = [];
    const seen = new Set([node.id]);
    let id = node.parent;
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent = nodes.get(id);
      if (!parent) break;
      result.push(parent);
      id = parent.parent;
    }
    return result;
  }

  function file(node: DriveNode): JsonObject {
    const mimeType =
      node.mimeType ??
      (node.kind === 'folder' ? FOLDER : node.kind === 'shortcut' ? SHORTCUT : DOC);
    const record: JsonObject = {
      [aliases.fileId ? 'fileId' : 'id']: node.id,
      [aliases.name ? 'name' : 'title']: node.title,
      mimeType,
      trashed: node.trashed ?? false,
      viewUrl: `https://drive.google.com/open?id=${node.id}`,
      owners: [{ displayName: SECRET.owner, emailAddress: 'owner-secret@example.com' }],
      path: `My Drive / ${SECRET.rawPath} / ${ancestors(node)
        .reverse()
        .map(({ title }) => title)
        .join(' / ')}`,
    };
    if (node.parent && !node.omitParent) {
      if (aliases.parents) record.parents = [node.parent];
      else record.parentId = node.parent;
    }
    if (node.sharedDrive) record[aliases.driveId ? 'driveId' : 'sharedDriveId'] = node.sharedDrive;
    if (node.kind === 'shortcut') {
      record.shortcutDetails = {
        targetMimeType: DOC,
        ...(node.target
          ? { [aliases.targetFileId ? 'targetFileId' : 'targetId']: node.target }
          : {}),
      };
    }
    return record;
  }

  const visible = (node: DriveNode | undefined): node is DriveNode =>
    node !== undefined && !revoked.has(node.id);

  function respond({ name, args }: Call): unknown {
    const keys = Object.keys(args).sort().join(',');
    if (name === 'get_file_metadata') {
      if (keys !== 'fileId' || typeof args.fileId !== 'string') return failure();
      const node = nodes.get(args.fileId === 'root' ? (rootId ?? '') : args.fileId);
      return visible(node) ? envelope(file(node)) : failure();
    }

    if (name === 'read_file_content') {
      if (
        keys !== 'fileId,includeComments' ||
        args.includeComments !== false ||
        typeof args.fileId !== 'string'
      )
        return failure();
      const node = nodes.get(args.fileId);
      if (!visible(node) || node.kind === 'folder') return failure();
      const body = node.kind === 'shortcut' ? SECRET.shortcutBody : (node.body ?? '');
      return envelope({
        [aliases.body ?? 'fileContent']: body,
        commentThreads: [
          {
            id: 'thread-1',
            content: `${SECRET.comment} ${node.comments ?? ''}`,
            author: { displayName: SECRET.owner },
            replies: [{ content: `${SECRET.comment} reply` }],
          },
        ],
        textFormattingNotSupported: node.textFormattingNotSupported ?? false,
      });
    }

    if (name === 'search_files') {
      if (
        typeof args.query !== 'string' ||
        args.excludeContentSnippets !== true ||
        !keys
          .split(',')
          .every((key) => ['excludeContentSnippets', 'pageToken', 'query'].includes(key))
      )
        return failure();
      let matches: DriveNode[];
      const children = LIST_CHILDREN.exec(args.query);
      const search = SEARCH_ANCESTORS.exec(args.query);
      const nameMatch = NAME_CONTAINS.exec(args.query);
      if (children) {
        const [, folderId] = children;
        if (!visible(nodes.get(folderId ?? ''))) return failure();
        matches = [...nodes.values()].filter(
          (node) => node.parent === folderId && !node.trashed && visible(node),
        );
      } else if (search) {
        const [, folderId, literal] = search;
        if (!visible(nodes.get(folderId ?? ''))) return failure();
        const text = (literal ?? '').replace(/\\(.)/g, '$1').toLowerCase();
        matches = [...nodes.values()].filter(
          (node) =>
            visible(node) &&
            !node.trashed &&
            ancestors(node).some(({ id }) => id === folderId) &&
            `${node.title} ${node.body ?? ''}`.toLowerCase().includes(text),
        );
      } else if (nameMatch) {
        const text = (nameMatch[1] ?? '').replace(/\\(.)/g, '$1').toLowerCase();
        matches = [...nodes.values()].filter(
          (node) => visible(node) && !node.trashed && node.title.toLowerCase().includes(text),
        );
      } else {
        return failure();
      }
      const files = [...matches.map(file), ...extraHits];
      const offset = typeof args.pageToken === 'string' ? Number(args.pageToken.slice(5)) : 0;
      const size = options.pageSize ?? 100;
      const page = files.slice(offset, offset + size);
      return envelope({
        files: page,
        ...(offset + size < files.length ? { nextPageToken: `page-${offset + size}` } : {}),
      });
    }
    return failure();
  }

  return {
    nodes,
    calls,
    events,
    extraHits,
    get maxInFlight() {
      return maxInFlight;
    },
    get inFlight() {
      return inFlight;
    },
    invoker() {
      return {
        async invoke(name: string, args: JsonObject) {
          const call = { name, args: structuredClone(args) };
          calls.push(call);
          const label = `${name}:${String(args.fileId ?? args.query)}`;
          events.push(`start ${label}`);
          inFlight += 1;
          maxInFlight = Math.max(inFlight, maxInFlight);
          try {
            const hold = holds.find((entry) => !entry.used && entry.match(call));
            if (hold) {
              hold.used = true;
              hold.arrive();
              await hold.promise;
            }
            if (options.delayMs)
              await new Promise((resolve) => setTimeout(resolve, options.delayMs));
            const override = overrides.get(name);
            const value = override ? override(call.args) : undefined;
            return value === undefined ? respond(call) : value;
          } finally {
            inFlight -= 1;
            events.push(`end ${label}`);
          }
        },
      };
    },
    /** Pauses the next matching call until it is released or rejected. */
    hold(match: (call: Call) => boolean) {
      let release!: () => void;
      let reject!: (error: Error) => void;
      let arrive!: () => void;
      const promise = new Promise<void>((resolve, fail) => {
        release = resolve;
        reject = fail;
      });
      const reached = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const hold: Hold = { match, promise, release, reject, reached, arrive, used: false };
      holds.push(hold);
      return hold;
    },
    /** Replaces responses of one tool. Return undefined to fall back to the mock. */
    override(name: string, fn: Override | undefined) {
      if (fn) overrides.set(name, fn);
      else overrides.delete(name);
    },
    setAliases(next: Aliases) {
      for (const key of Object.keys(aliases) as (keyof Aliases)[]) delete aliases[key];
      Object.assign(aliases, next);
    },
    update(id: string, change: Partial<DriveNode>) {
      const node = nodes.get(id);
      if (node) Object.assign(node, change);
    },
    revoke(id: string) {
      revoked.add(id);
    },
    restore(id: string) {
      revoked.delete(id);
    },
    reset() {
      calls.length = 0;
      events.length = 0;
      maxInFlight = 0;
    },
    fileRecord(id: string) {
      const node = nodes.get(id);
      if (!node) throw new Error(`unknown node ${id}`);
      return file(node);
    },
  };
}

export type DriveWorkspace = ReturnType<typeof createDriveWorkspace>;

export function execute(
  upstream: ExecuteToolParams['upstream'],
  rules: ScopeRule[],
  toolName: string,
  args: JsonObject,
  allowedActions: ExecuteToolParams['allowedActions'] = ['read'],
) {
  return gdriveAdapter.executeTool({
    upstream,
    rules,
    toolName,
    args,
    allowedActions,
    sessionCaps: { has: async () => false, grant: async () => {} },
  });
}

/** Lets pending promise callbacks run. */
export function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export const ID = {
  root: 'MyDrv0Root',
  top: 'FolderTop',
  allowed: 'FolderA',
  sub: 'SubA1',
  doc: 'DocA',
  subDoc: 'DocA1',
  trashed: 'TrashedDoc',
  flat: 'FolderB',
  flatDoc: 'DocB',
  outside: 'FolderOut',
  outsideDoc: 'DocOut',
  twin: 'doca',
  direct: 'DocDirect',
  shortOut: 'ShortOut',
  shortIn: 'ShortIn',
  shortToIn: 'ShortToIn',
  shared: 'SharedDrv1',
  sdSub: 'SdSub',
  sdSubDoc: 'SdSubDoc',
  sdSibling: 'SdSibling',
  sdSibDoc: 'SdSibDoc',
  sdRootDoc: 'SdRootDoc',
} as const;

/** My Drive and Shared Drive folders, files, trash and shortcuts used by most tests. */
export function driveTree(): DriveNode[] {
  return [
    { id: ID.root, title: 'My Drive', kind: 'folder' },
    { id: ID.top, title: 'Secret Top', kind: 'folder', parent: ID.root },
    { id: ID.allowed, title: 'Projects', kind: 'folder', parent: ID.top },
    { id: ID.sub, title: 'Research', kind: 'folder', parent: ID.allowed },
    { id: ID.subDoc, title: 'Paper draft', kind: 'file', parent: ID.sub, body: 'paper body' },
    { id: ID.doc, title: 'Plan', kind: 'file', parent: ID.allowed, body: 'plan body v1' },
    { id: ID.trashed, title: 'Plan old', kind: 'file', parent: ID.allowed, trashed: true },
    {
      id: ID.shortOut,
      title: 'Plan link out',
      kind: 'shortcut',
      parent: ID.allowed,
      target: ID.outsideDoc,
    },
    {
      id: ID.shortIn,
      title: 'Plan link in',
      kind: 'shortcut',
      parent: ID.allowed,
      target: ID.subDoc,
    },
    { id: ID.flat, title: 'Flat', kind: 'folder', parent: ID.top },
    { id: ID.flatDoc, title: 'Flat plan', kind: 'file', parent: ID.flat, body: 'flat body' },
    { id: ID.outside, title: 'Private', kind: 'folder', parent: ID.root },
    {
      id: ID.outsideDoc,
      title: 'Salary plan',
      kind: 'file',
      parent: ID.outside,
      body: 'SALARY-SECRET',
    },
    { id: ID.twin, title: 'Plan twin', kind: 'file', parent: ID.outside, body: 'TWIN-SECRET' },
    {
      id: ID.shortToIn,
      title: 'Back link plan',
      kind: 'shortcut',
      parent: ID.outside,
      target: ID.doc,
    },
    { id: ID.direct, title: 'Direct plan', kind: 'file', parent: ID.outside, body: 'direct body' },
    { id: ID.shared, title: 'Team Drive', kind: 'folder', sharedDrive: ID.shared },
    { id: ID.sdSub, title: 'Team Sub', kind: 'folder', parent: ID.shared, sharedDrive: ID.shared },
    {
      id: ID.sdSubDoc,
      title: 'Team plan',
      kind: 'file',
      parent: ID.sdSub,
      sharedDrive: ID.shared,
      body: 'team body',
    },
    {
      id: ID.sdSibling,
      title: 'Team Sibling',
      kind: 'folder',
      parent: ID.shared,
      sharedDrive: ID.shared,
    },
    {
      id: ID.sdSibDoc,
      title: 'Sibling plan',
      kind: 'file',
      parent: ID.sdSibling,
      sharedDrive: ID.shared,
      body: 'SIBLING-SECRET',
    },
    {
      id: ID.sdRootDoc,
      title: 'Root plan',
      kind: 'file',
      parent: ID.shared,
      omitParent: true,
      sharedDrive: ID.shared,
      body: 'shared root body',
    },
  ];
}
