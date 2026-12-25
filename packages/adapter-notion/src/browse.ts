import type { JsonObject, ScopedUpstreamInvoker, ScopeNode } from '@scopemcp/adapter-sdk';

const NOTION_HOSTS = [
  'notion.so',
  'www.notion.so',
  'notion.com',
  'www.notion.com',
  'app.notion.com',
];
const ID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}';
const EXACT_ID = new RegExp(`^(?:${ID_PATTERN})$`, 'i');
const PATH_ID = new RegExp(`(?<![0-9a-f])(?:${ID_PATTERN})(?![0-9a-f])`, 'gi');

function normalizeId(id: string): string {
  const hex = id.replaceAll('-', '').toLowerCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function parseNotionId(input: string): string | null {
  const trimmed = input.trim();
  if (EXACT_ID.test(trimmed)) return normalizeId(trimmed);

  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      (!NOTION_HOSTS.includes(url.hostname) && !url.hostname.endsWith('.notion.site'))
    ) {
      return null;
    }
    const id = Array.from(url.pathname.matchAll(PATH_ID)).at(-1)?.[0];
    return id ? normalizeId(id) : null;
  } catch {
    return null;
  }
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function parseBody(text: string) {
  let envelope: JsonObject | undefined;
  try {
    envelope = object(JSON.parse(text));
  } catch {
    // Notion can return its tagged body directly.
  }
  const body = envelope ? (typeof envelope.text === 'string' ? envelope.text : '') : text;
  const title = typeof envelope?.title === 'string' ? envelope.title.trim().slice(0, 200) : '';
  const metadataType = object(envelope?.metadata)?.type;
  const resourceType =
    metadataType === 'page' || metadataType === 'database' || metadataType === 'folder'
      ? metadataType
      : /^\s*<(page|database|folder)(?=[\s>/])/.exec(body)?.[1];
  if (!resourceType) throw new Error('NOTION_SCOPE_UNAVAILABLE');
  return { body, title, resourceType };
}

export async function browseNotionScope(upstream: ScopedUpstreamInvoker, input: JsonObject) {
  const id = typeof input.url === 'string' ? parseNotionId(input.url) : null;
  if (!id) throw new Error('INVALID_SCOPE_INPUT');

  const result = object(await upstream.invoke('notion-fetch', { id }));
  const content: unknown = result?.content;
  const item = Array.isArray(content)
    ? content.map(object).find((entry) => entry?.type === 'text' && typeof entry.text === 'string')
    : undefined;
  if (result?.isError === true || typeof item?.text !== 'string') {
    throw new Error('NOTION_SCOPE_UNAVAILABLE');
  }

  const { body, title, resourceType } = parseBody(item.text);
  const contentBody = /<content(?:\s[^>]*)?>([\s\S]*?)<\/content>/.exec(body)?.[1] ?? '';
  const children: ScopeNode[] = [];
  const seen = new Set([id]);
  for (const [, type, attributes, text] of contentBody.matchAll(
    /<(page|database)(?=[\s>/])([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g,
  )) {
    if (!attributes || (type !== 'page' && type !== 'database')) continue;
    const url = /(?:^|\s)url="([^"]*)"/.exec(attributes)?.[1]?.replace(/^\{\{(.*)\}\}$/, '$1');
    const resourceId = url ? parseNotionId(url) : null;
    if (!resourceId || seen.has(resourceId)) continue;
    seen.add(resourceId);
    children.push({
      resourceId,
      resourceType: type,
      title: (text ?? '')
        .replace(/<[^>]*>/g, '')
        .trim()
        .slice(0, 200),
      hasChildren: true,
    });
  }

  return {
    root: { resourceId: id, resourceType, title, hasChildren: children.length > 0 },
    children,
  };
}
