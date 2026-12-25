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
  const document = body.trim() ? parseDocument(body) : undefined;
  const preamble = document?.header.preamble;
  if (
    (body.trim() && !document) ||
    (preamble &&
      ((metadataType !== undefined && metadataType !== preamble.type) ||
        (envelope?.url !== undefined && refToId(envelope.url) !== preamble.id)))
  ) {
    throw new Error('NOTION_SCOPE_UNAVAILABLE');
  }
  const resourceType =
    metadataType === 'page' || metadataType === 'database' || metadataType === 'folder'
      ? metadataType
      : document?.header.name;
  if (resourceType !== 'page' && resourceType !== 'database' && resourceType !== 'folder')
    throw new Error('NOTION_SCOPE_UNAVAILABLE');
  return { body, title, resourceType, envelope, header: document?.header };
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
  for (const [, key, doubleQuoted, singleQuoted] of attributes.matchAll(
    /(?:^|\s)([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
  )) {
    if (key?.toLowerCase() === name) return doubleQuoted ?? singleQuoted;
  }
}

// Notion mixes tagged metadata, JSON values and Markdown. Read opening tags
// at element boundaries and consume quoted attributes as complete values.
function readTag(text: string, index: number) {
  const tag = /\s*<(\/?)([a-z][\w.-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/iy;
  tag.lastIndex = index;
  const match = tag.exec(text);
  if (!match?.[2]) return undefined;
  return {
    name: match[2].toLowerCase(),
    attributes: match[3] ?? '',
    closing: match[1] === '/',
    selfClosing: match[4] === '/',
    start: index + match[0].indexOf('<'),
    end: tag.lastIndex,
  };
}

const ROOT_TAGS = ['page', 'database', 'folder'];
const PREAMBLE =
  /^\s*Here is the result of "fetch" for the (Page|Database|Folder) with URL (https:\/\/\S+) as of \d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}):\r?\n/;
const CONTAINERS = new Set(['ancestor-path', 'data-sources', 'data-source', 'views']);
const JSON_ELEMENTS = new Set([
  'properties',
  'parent-data-source-schema',
  'data-source-state',
  'iconmetadata',
  'view',
]);

function documentHeader(body: string) {
  const preamble = PREAMBLE.exec(body);
  const header = readTag(body, preamble?.[0].length ?? 0);
  if (!header || header.closing || !ROOT_TAGS.includes(header.name)) return undefined;
  if (!preamble) return { ...header, preamble: undefined };

  const type = preamble[1]?.toLowerCase();
  const id = parseNotionId(preamble[2] ?? '');
  if (!id || type !== header.name || id !== refToId(attribute(header.attributes, 'url'))) {
    return undefined;
  }
  return { ...header, preamble: { type, id } };
}

interface DocumentSection {
  name: string;
  attributes: string;
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
  children: DocumentSection[];
}

function skipNarrative(body: string, index: number): number {
  const whitespace = /\s*/y;
  while (index < body.length) {
    whitespace.lastIndex = index;
    whitespace.exec(body);
    index = whitespace.lastIndex;
    if (body[index] === '<') return index;
    // A tag embedded in a narrative line is text.
    const newline = body.indexOf('\n', index);
    index = newline === -1 ? body.length : newline + 1;
  }
  return index;
}

function readElement(
  body: string,
  tag: NonNullable<ReturnType<typeof readTag>>,
): DocumentSection | undefined {
  const section: DocumentSection = { ...tag, innerStart: tag.end, innerEnd: tag.end, children: [] };
  if (tag.selfClosing) return section;

  if (CONTAINERS.has(tag.name)) {
    let index = tag.end;
    while (index < body.length) {
      const next = readTag(body, tag.name === 'ancestor-path' ? index : skipNarrative(body, index));
      if (!next) return undefined;
      if (next.closing) {
        if (next.name !== tag.name || next.attributes || next.selfClosing) return undefined;
        return { ...section, innerEnd: next.start, end: next.end };
      }
      const child = readElement(body, next);
      if (!child) return undefined;
      section.children.push(child);
      index = child.end;
    }
    return undefined;
  }

  const name = tag.name.replaceAll('.', '\\.');
  const delimiter = `</${name}\\s*>`;
  // Consume JSON strings atomically so embedded delimiters stay opaque.
  const close = JSON_ELEMENTS.has(tag.name)
    ? new RegExp(
        String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|[^"<]|<(?!/${name}\s*>))*(${delimiter})`,
        'iy',
      )
    : new RegExp(`(${delimiter})`, 'ig');
  close.lastIndex = tag.end;
  const match = close.exec(body);
  if (!match?.[1]) return undefined;
  return { ...section, innerEnd: close.lastIndex - match[1].length, end: close.lastIndex };
}

export function parseDocument(body: string) {
  const header = documentHeader(body);
  if (!header) return undefined;
  const sections: DocumentSection[] = [];
  if (header.selfClosing) return body.slice(header.end).trim() ? undefined : { header, sections };

  let index = header.end;
  while (index < body.length) {
    const tag = readTag(body, skipNarrative(body, index));
    if (!tag) return undefined;
    if (tag.closing) {
      if (
        tag.name !== header.name ||
        tag.attributes ||
        tag.selfClosing ||
        body.slice(tag.end).trim()
      )
        return undefined;
      return { header, sections };
    }

    if (tag.name === 'content' && !tag.selfClosing) {
      // Markdown is opaque. Its closing tag immediately precedes the root close.
      const closing = /<\/content\s*>\s*<\/(page|database|folder)\s*>\s*$/i.exec(
        body.slice(tag.end),
      );
      if (!closing || closing[1]?.toLowerCase() !== header.name) return undefined;
      const innerEnd = tag.end + closing.index;
      const end = innerEnd + closing[0].indexOf('>') + 1;
      sections.push({ ...tag, innerStart: tag.end, innerEnd, end, children: [] });
      return { header, sections };
    }

    const section = readElement(body, tag);
    if (!section) return undefined;
    sections.push(section);
    index = section.end;
  }
  return undefined;
}

export function documentSections(body: string): DocumentSection[] | undefined {
  return parseDocument(body)?.sections;
}

function documentSection(body: string, name: 'ancestor-path' | 'content') {
  const matches = documentSections(body)?.filter((section) => section.name === name);
  if (matches?.length === 1) return matches[0];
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
    const { body, title, resourceType, envelope, header } = parseBody(text);
    if (!body.trim()) return null;
    const bodyId = refToId(attribute(header?.attributes ?? '', 'url'));
    const envelopeId = refToId(envelope?.url);
    if (envelopeId && bodyId && envelopeId !== bodyId) return null;
    const id = envelopeId ?? bodyId;
    return id ? { id, type: resourceType, title, body } : null;
  } catch {
    return null;
  }
}

const TAG_BODY = `(?:"[^"]*"|'[^']*'|[^"'<>])*?`;
export const CHILD_TAG = new RegExp(
  String.raw`<(page|database)(?=[\s>/])(${TAG_BODY})(?:\/>|>([\s\S]*?)</\1\s*>)`,
  'g',
);
const CONTENT_TAG = new RegExp(
  String.raw`${CHILD_TAG.source}|</?[a-z][\w.-]*(?=[\s>/])${TAG_BODY}>`,
  'g',
);
export const SYNCED_BLOCK =
  /<synced-block-reference(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/synced-block-reference\s*>)/gi;

export function contentSection(body: string): string {
  const section = documentSection(body, 'content');
  return section ? body.slice(section.innerStart, section.innerEnd) : '';
}

export function contentChildren(body: string) {
  const section = contentSection(body)
    .replace(SYNCED_BLOCK, '')
    .replace(/^(?:[ \t]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, '')
    .replace(/(`+)[^\r\n]*?\1/g, '');
  return [...section.matchAll(CONTENT_TAG)].flatMap(([, type, attributes, text]) => {
    const id = refToId(attribute(attributes ?? '', 'url'));
    return id && (type === 'page' || type === 'database')
      ? [{ id, type, text: (text ?? '').replace(/<[^>]*>/g, '').trim() }]
      : [];
  });
}

export function ancestorPath(body: string): string {
  const section = documentSection(body, 'ancestor-path');
  return section ? body.slice(section.innerStart, section.innerEnd) : '';
}

export function ancestorEntries(body: string) {
  const path = ancestorPath(body);
  const entries: { id: string; title: string }[] = [];
  let index = 0;
  while (/\S/.test(path.slice(index))) {
    const tag = readTag(path, index);
    if (!tag || tag.closing) return [];
    const id = refToId(attribute(tag.attributes, 'url'));
    if (!id) return [];
    entries.push({ id, title: attribute(tag.attributes, 'title') ?? '' });
    index = tag.end;
    if (!tag.selfClosing) {
      const closeAt = path.indexOf('<', index);
      if (closeAt === -1) return [];
      const close = readTag(path, closeAt);
      if (!close?.closing || close.name !== tag.name || close.attributes || close.selfClosing)
        return [];
      index = close.end;
    }
  }
  return entries;
}

export function dataSourceIds(body: string): string[] {
  const groups = documentSections(body)?.filter(({ name }) => name === 'data-sources');
  if (groups?.length !== 1) return [];
  const ids = new Set<string>();
  for (const { name, attributes } of groups[0]?.children ?? []) {
    if (name !== 'data-source') continue;
    const url = attribute(attributes, 'url');
    const id = url && /^collection:\/\//i.test(url) ? refToId(url) : null;
    if (id) ids.add(id);
  }
  return [...ids];
}

export function rollupNames(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/"([^"\\]+)"\s*:\s*\{\s*"type"\s*:\s*"rollup"/g)].flatMap(([, name]) =>
      name === undefined ? [] : [name],
    ),
  );
}
