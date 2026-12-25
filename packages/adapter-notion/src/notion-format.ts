import type { JsonObject } from '@scopemcp/adapter-sdk';

const NOTION_HOSTS = [
  'notion.so',
  'www.notion.so',
  'notion.com',
  'www.notion.com',
  'app.notion.com',
];
export const ID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}';
export const EXACT_ID = new RegExp(`^(?:${ID_PATTERN})$`, 'i');
export const PATH_ID = new RegExp(`(?<![0-9a-f])(?:${ID_PATTERN})(?![0-9a-f])`, 'gi');

export function normalizeId(id: string): string {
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

export function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

export function parseBody(text: string) {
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
  if (resourceType !== 'page' && resourceType !== 'database' && resourceType !== 'folder')
    throw new Error('NOTION_SCOPE_UNAVAILABLE');
  return { body, title, resourceType, envelope };
}

export function refToId(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const unwrapped = ref
    .trim()
    .replace(/^\{\{([\s\S]*)\}\}$/, '$1')
    .trim();
  const collection = /^collection:\/\/(.*)$/i.exec(unwrapped);
  if (collection) {
    const id = collection[1] ?? '';
    return EXACT_ID.test(id) ? normalizeId(id) : null;
  }
  return parseNotionId(unwrapped);
}

export function extractIds(text: string): string[] {
  return [...new Set([...text.matchAll(PATH_ID)].map(([id]) => normalizeId(id)))];
}

export function notionUrl(id: string): string {
  return `https://www.notion.so/${id.replaceAll('-', '')}`;
}

export function resultText(value: unknown): string | undefined {
  const result = object(value);
  if (result?.isError === true || !Array.isArray(result?.content)) return undefined;
  for (const value of result.content) {
    const item = object(value);
    if (item?.type === 'text' && typeof item.text === 'string') return item.text;
  }
}

export function jsonResult(value: unknown): JsonObject | undefined {
  try {
    return object(JSON.parse(resultText(value) ?? ''));
  } catch {
    return undefined;
  }
}

export function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(
    attributes,
  );
  return match?.[1] ?? match?.[2];
}

export interface NotionDoc {
  id: string;
  type: 'page' | 'database' | 'folder';
  title: string;
  body: string;
}

export function parseFetchResult(value: unknown): NotionDoc | null {
  const text = resultText(value);
  if (text === undefined) return null;
  try {
    const { body, title, resourceType, envelope } = parseBody(text);
    if (!body.trim()) return null;
    const header = /^\s*<(page|database|folder)(?=[\s>/])([^>]*)>/.exec(body);
    const bodyId = refToId(attribute(header?.[2] ?? '', 'url'));
    const envelopeId = refToId(envelope?.url);
    if (envelopeId && bodyId && envelopeId !== bodyId) return null;
    const id = envelopeId ?? bodyId;
    return id ? { id, type: resourceType, title, body } : null;
  } catch {
    return null;
  }
}

export const CONTENT = /(<content(?:\s[^>]*)?>)([\s\S]*?)(<\/content>)/g;
export const CHILD_TAG = /<(page|database)(?=[\s>/])([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
export const ANCESTOR_PATH = /<ancestor-path(?:\s[^>]*)?>([\s\S]*?)<\/ancestor-path>/g;
export const SYNCED_BLOCK =
  /<synced-block-reference(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/synced-block-reference\s*>)/gi;

export function contentSection(body: string): string {
  return [...body.matchAll(CONTENT)][0]?.[2] ?? '';
}

export function contentChildren(body: string) {
  const section = contentSection(body)
    .replace(SYNCED_BLOCK, '')
    .replace(/^(?:[ \t]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, '')
    .replace(/(`+)[^\r\n]*?\1/g, '');
  return [...section.matchAll(CHILD_TAG)].flatMap(([, type, attributes, text]) => {
    const id = refToId(attribute(attributes ?? '', 'url'));
    return id && (type === 'page' || type === 'database')
      ? [{ id, type, text: (text ?? '').replace(/<[^>]*>/g, '').trim() }]
      : [];
  });
}

export function ancestorPath(body: string): string {
  return (
    [...(body.split(/<content(?=[\s>/])/i, 1)[0]?.matchAll(ANCESTOR_PATH) ?? [])][0]?.[1] ?? ''
  );
}

export function ancestorEntries(body: string) {
  const path = ancestorPath(body);
  return [...path.matchAll(/<[\w-]+\s+([^>]+)>/g)].flatMap(([, attributes]) => {
    const id = refToId(attribute(attributes ?? '', 'url'));
    return id ? [{ id, title: attribute(attributes ?? '', 'title') ?? '' }] : [];
  });
}

export function dataSourceIds(body: string): string[] {
  const metadata = body.replace(CONTENT, '');
  return [
    ...new Set(
      [...metadata.matchAll(/<data-source\s+([^>]+)>/g)].flatMap(([, attrs]) => {
        const id = refToId(attribute(attrs ?? '', 'url'));
        return id ? [id] : [];
      }),
    ),
  ];
}

export function rollupNames(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/"([^"\\]+)"\s*:\s*\{\s*"type"\s*:\s*"rollup"/g)].flatMap(([, name]) =>
      name === undefined ? [] : [name],
    ),
  );
}
