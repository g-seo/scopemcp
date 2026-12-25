import type { MembershipProof } from './membership.js';
import {
  ancestorEntries,
  attribute,
  CHILD_TAG,
  contentChildren,
  extractIds,
  normalizeId,
  notionUrl,
  object,
  PATH_ID,
  parseDocument,
  refToId,
  SYNCED_BLOCK,
} from './notion-format.js';

export const MASK = '[masked]';

const NOTION_URL =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:notion\.so|notion\.com|notion\.site)\b(?::\d+)?(?:[/?#][^\s<>"'()[\]{}]*)?/gi;
const REFERENCE_URL = /(?:collection|notion):\/\/[^\s<>"'()[\]{}]+/gi;
const MENTION = /<mention(?:-([\w-]+))?(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/mention(?:-\1)?\s*>)/gi;
const PARENT_SCHEMA =
  /<parent-data-source-schema(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/parent-data-source-schema\s*>)/gi;
const DATA_SOURCE_STATE =
  /<data-source-state(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/data-source-state\s*>)/gi;
const FOLDER_TAG = /<folder(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/folder\s*>)/gi;
const PREVIEW =
  /<database[_-]preview(?:\.rows)?(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\/database[_-]preview(?:\.rows)?\s*>)/gi;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function approvedReference(text: string, allowed: ReadonlySet<string>): boolean {
  const ids = extractIds(decoded(text));
  return ids.length > 0 && ids.every((id) => allowed.has(id));
}

export function maskText(text: string, allowed: ReadonlySet<string>): string {
  const maskLink = (link: string, url: string) => {
    const destination = decoded(url);
    const isNotion =
      [...destination.matchAll(NOTION_URL)].length > 0 ||
      [...destination.matchAll(REFERENCE_URL)].length > 0;
    return (isNotion || extractIds(destination).length > 0) &&
      !approvedReference(destination, allowed)
      ? MASK
      : link;
  };

  return text
    .replace(SYNCED_BLOCK, MASK)
    .replace(PARENT_SCHEMA, MASK)
    .replace(PREVIEW, MASK)
    .replace(MENTION, (mention, kind: string | undefined) =>
      kind?.toLowerCase() === 'date' || approvedReference(mention, allowed) ? mention : MASK,
    )
    .replace(
      /!?\[(?:\\.|[^[\]\\]|\[(?:\\.|[^\]\\])*\])*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^\r\n]*?["'])?\s*\)/g,
      (link, angled: string | undefined, url: string | undefined) =>
        maskLink(link, angled ?? url ?? ''),
    )
    .replace(/<a\b([^>]*?)>[\s\S]*?<\/a\s*>/gi, (link, attrs: string) =>
      maskLink(
        link,
        attribute(attrs, 'href') ?? /\bhref\s*=\s*([^\s"'=<>]+)/i.exec(attrs)?.[1] ?? '',
      ),
    )
    .replace(NOTION_URL, (url) => (approvedReference(url, allowed) ? url : MASK))
    .replace(REFERENCE_URL, (url) => (approvedReference(url, allowed) ? url : MASK))
    .replace(PATH_ID, (id) => (allowed.has(normalizeId(id)) ? id : MASK));
}

// Relation and rollup values may contain copied titles or aggregates without a resource ID.
export function privatePropertyNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const [, body] of text.matchAll(
    /<(?:parent-data-source-schema|data-source-state)(?:\s[^>]*)?>([\s\S]*?)<\/(?:parent-data-source-schema|data-source-state)>/gi,
  )) {
    try {
      collectPrivateProperties(JSON.parse(body ?? ''), names);
    } catch {
      for (const [, name] of (body ?? '').matchAll(
        /"([^"\\]+)"\s*:\s*\{\s*"type"\s*:\s*"(?:relation|rollup)"/g,
      )) {
        if (name !== undefined) names.add(name);
      }
    }
  }
  return names;
}

function collectPrivateProperties(value: unknown, names: Set<string>) {
  if (Array.isArray(value)) {
    for (const item of value) collectPrivateProperties(item, names);
    return;
  }
  for (const [key, entry] of Object.entries(object(value) ?? {})) {
    const property = object(entry);
    if (property?.type === 'rollup' || property?.type === 'relation') names.add(key);
    else collectPrivateProperties(entry, names);
  }
}

export function sanitizeJson(
  value: unknown,
  allowed: ReadonlySet<string>,
  privateNames: ReadonlySet<string>,
): unknown {
  if (typeof value === 'string') return maskText(value, allowed);
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item, allowed, privateNames));
  const record = object(value);
  if (!record) return value;
  if (record.type === 'rollup' || record.type === 'relation') return MASK;
  const referenceId = refToId(record.url);
  if (referenceId && !allowed.has(referenceId)) return MASK;
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => !/^(?:path|database[_-]preview(?:\.rows)?)$/i.test(key))
      .map(([key, entry]) => [
        maskText(key, allowed),
        privateNames.has(key) || /^(?:relation|rollup)$/i.test(key)
          ? MASK
          : sanitizeJson(entry, allowed, privateNames),
      ]),
  );
}

export function maskPageBody(body: string, proof: MembershipProof): string {
  const allowed = new Set(proof.allowedIds);
  if (proof.childrenAllowed) {
    for (const { id } of contentChildren(body)) allowed.add(id);
  }
  const privateNames = privatePropertyNames(body);
  const doc = parseDocument(body);
  if (!doc) return MASK;
  const { header, sections } = doc;

  const parts: string[] = [];
  for (const { name, start, end, innerStart, innerEnd } of sections) {
    if (name === 'ancestor-path') {
      const entries = ancestorEntries(body)
        .filter(({ id }) => proof.keepAncestorIds.has(id))
        .map(
          ({ id, title }) =>
            `<parent url="${notionUrl(id)}" title="${title.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}" />`,
        );
      if (entries.length) parts.push(`<ancestor-path>${entries.join('')}</ancestor-path>`);
    } else if (name === 'properties') {
      if (innerStart === innerEnd) {
        parts.push(body.slice(start, end));
        continue;
      }
      let properties: string;
      try {
        const value: unknown = JSON.parse(body.slice(innerStart, innerEnd));
        properties = JSON.stringify(sanitizeJson(value, allowed, privateNames));
      } catch {
        properties = MASK;
      }
      parts.push(`<properties>${properties}</properties>`);
    } else if (name === 'content') {
      const content = body
        .slice(innerStart, innerEnd)
        .replace(SYNCED_BLOCK, MASK)
        .replace(FOLDER_TAG, MASK)
        .replace(CHILD_TAG, (tag: string, _type: string, attrs: string) => {
          const id = refToId(attribute(attrs, 'url'));
          return proof.childrenAllowed && id && allowed.has(id) ? tag : MASK;
        });
      parts.push(body.slice(start, innerStart) + content + body.slice(innerEnd, end));
    }
  }
  const opening = body.slice(header.start, header.end);
  const sanitized = header.selfClosing
    ? opening
    : [opening, ...parts, `</${header.name}>`].join('\n');
  return maskText(sanitized.replace(PARENT_SCHEMA, '').replace(DATA_SOURCE_STATE, ''), allowed);
}
