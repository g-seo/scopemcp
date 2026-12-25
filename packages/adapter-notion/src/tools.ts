import type {
  AdapterToolOutcome,
  ExecuteToolParams,
  ScopedUpstreamInvoker,
} from '@scopemcp/adapter-sdk';
import { maskPageBody, maskText, privatePropertyNames, sanitizeJson } from './masking.js';
import { type NotionRule, validRules, verifyMembership } from './membership.js';
import {
  ancestorEntries,
  contentChildren,
  dataSourceIds,
  jsonResult,
  notionUrl,
  object,
  parseFetchResult,
  parseNotionId,
  refToId,
  rollupNames,
} from './notion-format.js';

function deny(reasonCode: string, targetId?: string): AdapterToolOutcome {
  return { decision: 'DENY', reasonCode, targetId };
}

function limitInvoker(upstream: ScopedUpstreamInvoker, max = 4): ScopedUpstreamInvoker {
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

async function notionFetch(
  { upstream, sessionCaps }: ExecuteToolParams,
  rules: NotionRule[],
  id: string,
): Promise<AdapterToolOutcome> {
  const proof = await verifyMembership(upstream, rules, id);
  if ('deny' in proof) return deny(proof.deny, id);
  const { doc, allowedIds, reasonCode } = proof;
  const text = maskPageBody(doc.body, proof);
  for (const [ref] of text.matchAll(/(?:notion-file-block|file|attachment):\/\/[^\s"'<>)}\]]+/g)) {
    await sessionCaps.grant(ref);
  }
  return {
    decision: 'ALLOW',
    targetId: id,
    reasonCode,
    sanitizedPayload: {
      id,
      type: doc.type,
      title: maskText(doc.title, allowedIds),
      url: notionUrl(id),
      text,
    },
  };
}

async function notionSearch(
  upstream: ScopedUpstreamInvoker,
  rules: NotionRule[],
  query: string,
): Promise<AdapterToolOutcome> {
  const invoker = limitInvoker(upstream);
  const rootIds = [...new Set(rules.map(({ resourceId }) => resourceId))];
  const roots = (
    await Promise.all(
      rootIds.map(async (id) => {
        const doc = await invoker
          .invoke('notion-fetch', { id })
          .then(parseFetchResult)
          .catch(() => null);
        if (doc?.id !== id) return null;
        return {
          id,
          includesDescendants: rules.find(({ resourceId }) => resourceId === id)
            ?.includeDescendants,
          ancestors: new Set(ancestorEntries(doc.body).map(({ id }) => id)),
          children: new Set(contentChildren(doc.body).map(({ id }) => id)),
        };
      }),
    )
  ).filter((root) => root !== null);

  // Compare only surviving roots so a cyclic link cannot eliminate both searches.
  const remaining = [...roots];
  for (const root of roots) {
    if (
      remaining.some(
        (parent) =>
          parent.id !== root.id &&
          parent.includesDescendants &&
          (root.ancestors.has(parent.id) || parent.children.has(root.id)),
      )
    )
      remaining.splice(remaining.indexOf(root), 1);
  }

  const resultSets = await Promise.all(
    remaining.map(async ({ id }) => {
      try {
        const result = jsonResult(
          await invoker.invoke('notion-search', {
            query,
            query_type: 'internal',
            page_url: notionUrl(id),
          }),
        );
        return Array.isArray(result?.results) ? result.results : null;
      } catch {
        return null;
      }
    }),
  );
  if (!resultSets.some((results) => results !== null)) return deny('UPSTREAM_ERROR');

  const hits = new Map<string, Record<string, unknown>>();
  for (const entry of resultSets.flatMap((results) => results ?? [])) {
    const hit = object(entry);
    if (!hit) continue;
    const urlId = refToId(hit.url);
    const explicitId = refToId(hit.id);
    if (urlId && explicitId && urlId !== explicitId) continue;
    const id = urlId ?? explicitId;
    if (id && !hits.has(id)) hits.set(id, hit);
    if (hits.size === 20) break;
  }

  const results = (
    await Promise.all(
      [...hits].map(async ([id, hit]) => {
        const proof = await verifyMembership(invoker, rules, id, {
          pathHint: typeof hit.path === 'string' ? hit.path : undefined,
        });
        if ('deny' in proof) return null;
        const { doc, allowedIds, chain } = proof;
        return {
          id,
          type: doc.type,
          title: maskText(typeof hit.title === 'string' ? hit.title : doc.title, allowedIds),
          url: notionUrl(id),
          highlight: maskText(typeof hit.highlight === 'string' ? hit.highlight : '', allowedIds),
          path: chain
            .map(({ title }) => maskText(title, allowedIds))
            .filter(Boolean)
            .join(' / '),
        };
      }),
    )
  ).filter((hit) => hit !== null);

  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const score = ({ title, highlight }: (typeof results)[number]) =>
    terms.reduce(
      (total, term) =>
        total +
        2 * Number(title.toLowerCase().includes(term)) +
        Number(highlight.toLowerCase().includes(term)),
      0,
    );
  results.sort((a, b) => score(b) - score(a));
  return {
    decision: 'ALLOW',
    targetId: null,
    reasonCode: 'ALLOW_SEARCH',
    sanitizedPayload: { results },
  };
}

async function notionQueryDatabase(
  upstream: ScopedUpstreamInvoker,
  rules: NotionRule[],
  id: string,
): Promise<AdapterToolOutcome> {
  const proof = await verifyMembership(upstream, rules, id);
  if ('deny' in proof) return deny(proof.deny, id);
  if (proof.doc.type !== 'database') return deny('NOT_A_DATABASE', id);
  if (!proof.childrenAllowed) return deny('DESCENDANTS_NOT_ALLOWED', id);
  const sources = dataSourceIds(proof.doc.body);
  if (!sources.length) return deny('NO_DATA_SOURCE', id);

  const invoker = limitInvoker(upstream);
  try {
    const pages = await Promise.all(
      sources.map(async (source) => {
        const result = jsonResult(
          await invoker.invoke('notion-query-data-sources', {
            data: { mode: 'rows', data_source_url: `collection://${source}`, limit: 100 },
          }),
        );
        if (!Array.isArray(result?.results)) throw new Error('UPSTREAM_ERROR');
        return { rows: result.results, hasMore: result.has_more === true };
      }),
    );
    const rows = pages.flatMap((page) => page.rows);
    const truncated = pages.some((page) => page.hasMore);
    const allowed = new Set(proof.allowedIds);
    for (const row of rows) {
      const rowId = refToId(object(row)?.url);
      if (rowId) allowed.add(rowId);
    }
    const privateNames = new Set([
      ...privatePropertyNames(proof.doc.body),
      ...rollupNames(proof.doc.body),
    ]);
    return {
      decision: 'ALLOW',
      targetId: id,
      reasonCode: proof.reasonCode,
      sanitizedPayload: { id, rows: sanitizeJson(rows, allowed, privateNames), truncated },
    };
  } catch {
    return deny('UPSTREAM_ERROR', id);
  }
}

export async function executeNotionTool(params: ExecuteToolParams): Promise<AdapterToolOutcome> {
  const { args, toolName, upstream } = params;
  const search = toolName === 'notion_search';
  if (!search && toolName !== 'notion_fetch' && toolName !== 'notion_query_database') {
    return deny('UNKNOWN_TOOL');
  }
  const value = args[search ? 'query' : 'id'];
  if (
    Object.keys(args).length !== 1 ||
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > (search ? 500 : 2048)
  )
    return deny('INVALID_ARGS');
  const id = search ? null : parseNotionId(value);
  if (!search && !id) return deny('INVALID_ARGS');
  const rules = validRules(params.rules);
  if (!rules.length) return deny('NO_SCOPE');
  if (!id) return notionSearch(upstream, rules, value);
  return toolName === 'notion_fetch'
    ? notionFetch(params, rules, id)
    : notionQueryDatabase(upstream, rules, id);
}
