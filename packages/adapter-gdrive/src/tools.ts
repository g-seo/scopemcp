import type {
  AdapterToolOutcome,
  ExecuteToolParams,
  JsonObject,
  ScopedUpstreamInvoker,
} from '@scopemcp/adapter-sdk';
import {
  type DriveContent,
  type DriveItem,
  driveUrl,
  hitId,
  isConcreteDriveId,
  parseDriveId,
  parseReadContent,
  parseSearchResult,
} from './drive-format.js';
import { boundaryPath, maskDriveText, permittedIds } from './masking.js';
import {
  type AccessibleFile,
  type DriveRule,
  loadItem,
  resolveAccessibleFile,
  type VerifyContext,
  validRules,
} from './membership.js';

export const MAX_CONCURRENCY = 4;
export const MAX_RESULTS = 20;
const MAX_CANDIDATES = 40;
const MAX_SEARCH_PAGES = 5;

function deny(reasonCode: string, targetId?: string): AdapterToolOutcome {
  return { decision: 'DENY', reasonCode, targetId };
}

/** Shares at most `max` concurrent upstream calls between all work of one invocation. */
export function limitInvoker(
  upstream: ScopedUpstreamInvoker,
  max = MAX_CONCURRENCY,
): ScopedUpstreamInvoker {
  const waiting: (() => void)[] = [];
  let inFlight = 0;
  return {
    async invoke(name, args) {
      if (inFlight === max) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        inFlight += 1;
      }
      try {
        return await upstream.invoke(name, args);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else inFlight -= 1;
      }
    },
  };
}

/** Escapes text for a single-quoted Drive query literal. Backslashes go first. */
export function escapeDriveLiteral(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

/**
 * Starts read_file_content without waiting for authorization. The returned promise never
 * rejects, so a discarded read cannot cause an unhandled rejection.
 */
function startRead(upstream: ScopedUpstreamInvoker, fileId: string): Promise<DriveContent | null> {
  return (async () =>
    parseReadContent(
      await upstream.invoke('read_file_content', { fileId, includeComments: false }),
      fileId,
    ))().catch(() => null);
}

function project(rules: DriveRule[], { proof, shortcut }: AccessibleFile) {
  const permitted = permittedIds(rules, proof, ...(shortcut ? [shortcut] : []));
  const { item } = proof;
  return {
    permitted,
    result: {
      id: item.id,
      type: 'file' as const,
      mimeType: item.mimeType,
      title: maskDriveText(item.title, permitted).slice(0, 200),
      url: driveUrl(item.id, item.kind),
      path: boundaryPath(proof, permitted),
    },
  };
}

async function driveRead(
  upstream: ScopedUpstreamInvoker,
  rules: DriveRule[],
  id: string,
): Promise<AdapterToolOutcome> {
  const ctx: VerifyContext = { upstream, rules, budget: { hops: 0 } };
  const item = await loadItem(ctx, id);
  if ('deny' in item) return deny(item.deny, id);
  if (item.trashed) return deny('TRASHED', id);
  if (item.kind === 'folder') return deny('FOLDER_NOT_READABLE', id);

  // Read an ordinary file while its ancestors are verified. Discard the body on denial.
  const speculative = item.kind === 'file' ? startRead(upstream, item.id) : null;
  const access = await resolveAccessibleFile(ctx, item);
  if ('deny' in access) return deny(access.deny, id);
  const content = await (speculative ?? startRead(upstream, access.proof.item.id));
  if (!content) return deny('READ_FAILED', id);

  const { permitted, result } = project(rules, access);
  return {
    decision: 'ALLOW',
    targetId: id,
    reasonCode: access.shortcut ? 'ALLOW_SHORTCUT' : access.proof.reasonCode,
    sanitizedPayload: {
      ...result,
      text: maskDriveText(content.text, permitted),
      textFormattingNotSupported: content.textFormattingNotSupported,
    },
  };
}

interface Candidate {
  id: string;
  /** Live metadata fetched in this invocation, with the budget it used. */
  ctx?: VerifyContext;
  item?: DriveItem;
}

async function searchFolder(
  invoker: ScopedUpstreamInvoker,
  folderId: string,
  literal: string,
): Promise<Candidate[] | null> {
  const candidates: Candidate[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  try {
    for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
      const args: JsonObject = {
        query: `'${folderId}' in ancestors and trashed = false and fullText contains '${literal}'`,
        excludeContentSnippets: true,
      };
      if (pageToken) args.pageToken = pageToken;
      const result = parseSearchResult(await invoker.invoke('search_files', args));
      for (const entry of result.files) {
        const id = hitId(entry);
        if (id) candidates.push({ id });
      }
      pageToken = result.nextPageToken;
      if (!pageToken || seenTokens.has(pageToken) || candidates.length >= MAX_CANDIDATES) break;
      seenTokens.add(pageToken);
    }
  } catch {
    return null;
  }
  return candidates;
}

async function matchFile(
  invoker: ScopedUpstreamInvoker,
  rules: DriveRule[],
  fileId: string,
  terms: string[],
): Promise<Candidate[] | null> {
  // A direct file grant is matched locally against its live title, without listing siblings.
  const ctx: VerifyContext = { upstream: invoker, rules, budget: { hops: 0 } };
  const item = await loadItem(ctx, fileId);
  if ('deny' in item) return null;
  const title = item.title.toLowerCase();
  return terms.every((term) => title.includes(term)) ? [{ id: fileId, ctx, item }] : [];
}

async function driveSearch(
  upstream: ScopedUpstreamInvoker,
  rules: DriveRule[],
  query: string,
): Promise<AdapterToolOutcome> {
  const invoker = limitInvoker(upstream);
  const literal = escapeDriveLiteral(query);
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const sources: Promise<Candidate[] | null>[] = [];
  const seenSources = new Set<string>();
  for (const rule of rules) {
    if (seenSources.has(rule.resourceId)) continue;
    if (rule.resourceType === 'folder' && rule.includeDescendants) {
      sources.push(searchFolder(invoker, rule.resourceId, literal));
    } else if (rule.resourceType === 'file') {
      sources.push(matchFile(invoker, rules, rule.resourceId, terms));
    } else {
      // A folder without descendants grants only itself, which has no readable body.
      continue;
    }
    seenSources.add(rule.resourceId);
  }

  const found = await Promise.all(sources);
  if (found.length > 0 && found.every((candidates) => candidates === null)) {
    return deny('UPSTREAM_ERROR');
  }
  const candidates = new Map<string, Candidate>();
  for (const candidate of found.flatMap((list) => list ?? [])) {
    if (!candidates.has(candidate.id)) candidates.set(candidate.id, candidate);
    if (candidates.size === MAX_CANDIDATES) break;
  }

  const verified = await Promise.all(
    [...candidates.values()].map(async (candidate) => {
      const ctx = candidate.ctx ?? { upstream: invoker, rules, budget: { hops: 0 } };
      const item = candidate.item ?? (await loadItem(ctx, candidate.id));
      if ('deny' in item) return null;
      const access = await resolveAccessibleFile(ctx, item);
      return 'deny' in access ? null : project(rules, access).result;
    }),
  );

  const results = new Map<string, ReturnType<typeof project>['result']>();
  for (const result of verified) {
    if (result && !results.has(result.id)) results.set(result.id, result);
    if (results.size === MAX_RESULTS) break;
  }
  return {
    decision: 'ALLOW',
    targetId: null,
    reasonCode: 'ALLOW_SEARCH',
    sanitizedPayload: { results: [...results.values()] },
  };
}

const TOOL_ARGUMENT: Record<string, string> = { gdrive_search: 'query', gdrive_read: 'id' };

export async function executeDriveTool(params: ExecuteToolParams): Promise<AdapterToolOutcome> {
  const { args, toolName, upstream } = params;
  const key = Object.hasOwn(TOOL_ARGUMENT, toolName) ? TOOL_ARGUMENT[toolName] : undefined;
  if (!key) return deny('UNKNOWN_TOOL');
  if (!params.allowedActions.includes('read')) return deny('ACTION_NOT_ALLOWED');
  const search = toolName === 'gdrive_search';
  const value = args[key];
  if (
    Object.keys(args).length !== 1 ||
    !Object.hasOwn(args, key) ||
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > (search ? 500 : 2048)
  )
    return deny('INVALID_ARGS');
  const id = search ? null : parseDriveId(value);
  if (!search && !isConcreteDriveId(id)) return deny('INVALID_ARGS');
  const rules = validRules(params.rules);
  if (!rules.length) return deny('NO_SCOPE');
  return id ? driveRead(upstream, rules, id) : driveSearch(upstream, rules, value.trim());
}
