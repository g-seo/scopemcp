import {
  type JsonObject,
  type ScopedUpstreamInvoker,
  type ScopeNode,
  scopeSearchQuery,
  scopeSearchTitle,
} from '@scopemcp/adapter-sdk';
import {
  contentChildren,
  jsonResult,
  object,
  parseBody,
  parseNotionId,
  refToId,
  resultText,
} from './notion-format.js';

export async function browseNotionScope(upstream: ScopedUpstreamInvoker, input: JsonObject) {
  const id = typeof input.url === 'string' ? parseNotionId(input.url) : null;
  if (!id) throw new Error('INVALID_SCOPE_INPUT');

  const text = resultText(await upstream.invoke('notion-fetch', { id }));
  if (text === undefined) throw new Error('NOTION_SCOPE_UNAVAILABLE');

  const { body, title, resourceType } = parseBody(text);
  const children: ScopeNode[] = [];
  const seen = new Set([id]);
  for (const child of contentChildren(body)) {
    if (seen.has(child.id)) continue;
    seen.add(child.id);
    children.push({
      resourceId: child.id,
      resourceType: child.type,
      title: child.text.slice(0, 200),
      hasChildren: true,
    });
  }

  return {
    root: { resourceId: id, resourceType, title, hasChildren: children.length > 0 },
    children,
  };
}

export async function searchNotionScope(upstream: ScopedUpstreamInvoker, input: JsonObject) {
  const query = scopeSearchQuery(input.query);
  const result = jsonResult(
    await upstream.invoke('notion-search', { query, query_type: 'internal' }),
  );
  if (!Array.isArray(result?.results)) throw new Error('NOTION_SCOPE_UNAVAILABLE');

  const results = new Map<string, ScopeNode>();
  const term = query.toLowerCase();
  for (const entry of result.results) {
    const hit = object(entry);
    if (!hit || (hit.type !== 'page' && hit.type !== 'database')) continue;
    const urlId = refToId(hit.url);
    const explicitId = refToId(hit.id);
    if (urlId && explicitId && urlId !== explicitId) continue;
    const resourceId = urlId ?? explicitId;
    if (!resourceId || results.has(resourceId)) continue;
    if (typeof hit.title !== 'string' || !hit.title.toLowerCase().includes(term)) continue;
    results.set(resourceId, {
      resourceId,
      resourceType: hit.type,
      title: scopeSearchTitle(hit.title),
      hasChildren: true,
    });
    if (results.size === 20) break;
  }
  return { results: [...results.values()] };
}
