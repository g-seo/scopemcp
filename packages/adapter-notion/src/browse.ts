import type { JsonObject, ScopedUpstreamInvoker, ScopeNode } from '@scopemcp/adapter-sdk';
import { contentChildren, parseBody, parseNotionId, resultText } from './notion-format.js';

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
