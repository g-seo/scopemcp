import type { ScopeRule } from '@scopemcp/adapter-sdk';
import { isPlainObject } from './selector.js';

/**
 * Masks references to another service's resources in an adapter's output (D9).
 *
 * A Google Drive URL in Notion content, or a Notion URL in Drive content, survives only when the
 * session explicitly allows that exact resource for reading. Anything that cannot be proven
 * allowed, including malformed or ambiguous destinations, is replaced with MASKED.
 */
export const MASKED = '[masked]';

export const GDRIVE_ADAPTER_ID = 'gdrive';
export const NOTION_ADAPTER_ID = 'notion';

export interface CrossServiceGrants {
  /** Case-sensitive Google Drive IDs. */
  gdrive: ReadonlySet<string>;
  /** Notion UUIDs as 32 lowercase hexadecimal digits. */
  notion: ReadonlySet<string>;
}

type Service = 'gdrive' | 'notion';

const DRIVE_HOSTS = new Set([
  'drive.google.com',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'drive.usercontent.google.com',
]);
const DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;
const NOTION_HOST = /(?:^|\.)notion\.(?:so|com|site)$/;
const NOTION_ID =
  /(?:^|[^0-9a-f])([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** Normalizes a compact or hyphenated Notion UUID to 32 lowercase hexadecimal digits. */
export function normalizeNotionId(value: string): string | null {
  const compact = value.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) return null;
  if (value.includes('-') && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return compact;
}

/** Collects the resource IDs that the session's active read rules explicitly allow. */
export function collectCrossServiceGrants(
  rules: readonly ScopeRule[],
  sessionId: string,
): CrossServiceGrants {
  const gdrive = new Set<string>();
  const notion = new Set<string>();
  for (const rule of rules) {
    if (rule.sessionId !== sessionId || !rule.actions.includes('read')) continue;
    const resourceId = isPlainObject(rule.selector) ? rule.selector.resourceId : undefined;
    if (typeof resourceId !== 'string') continue;
    if (rule.adapterId === GDRIVE_ADAPTER_ID) {
      if (DRIVE_ID.test(resourceId) && resourceId !== 'root') gdrive.add(resourceId);
    } else if (rule.adapterId === NOTION_ADAPTER_ID) {
      const id = normalizeNotionId(resourceId);
      if (id) notion.add(id);
    }
  }
  return { gdrive, notion };
}

/** The services whose references must be masked in output from the given adapter. */
export function foreignServices(adapterId: string): Service[] {
  const services: Service[] = [];
  if (adapterId !== GDRIVE_ADAPTER_ID) services.push('gdrive');
  if (adapterId !== NOTION_ADAPTER_ID) services.push('notion');
  return services;
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    let code: number | undefined;
    if (lower.startsWith('#x')) code = Number.parseInt(lower.slice(2), 16);
    else if (lower.startsWith('#')) code = Number.parseInt(lower.slice(1), 10);
    else {
      const named: Record<string, string> = {
        amp: '&',
        colon: ':',
        sol: '/',
        period: '.',
        quot: '"',
        apos: "'",
        lt: '<',
        gt: '>',
        quest: '?',
        equals: '=',
        num: '#',
      };
      return named[lower] ?? match;
    }
    return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function decodePercent(sequence: string): string {
  try {
    return decodeURIComponent(sequence);
  } catch {
    return sequence.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

/** Percent-decodes repeatedly so encoded hosts cannot hide a reference. Never throws. */
function safeDecode(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i++) {
    const next = current.replace(/(?:%[0-9a-f]{2})+/gi, decodePercent);
    if (next === current) break;
    current = next;
  }
  return current;
}

function parseCandidate(raw: string): URL | null {
  const value = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return URL.parse(value);
  if (value.startsWith('//')) return URL.parse(`https:${value}`);
  return URL.parse(`https://${value}`);
}

function serviceOf(url: URL): Service | null {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (DRIVE_HOSTS.has(host)) return 'gdrive';
  if (NOTION_HOST.test(host)) return 'notion';
  return null;
}

function driveId(url: URL): string | null {
  const path = url.pathname;
  const match =
    /^\/(?:file|document|spreadsheets|presentation|forms|drawings)(?:\/u\/\d+)?\/d\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(
      path,
    ) ?? /^\/drive(?:\/u\/\d+)?\/folders\/([A-Za-z0-9_-]+)\/?$/.exec(path);
  if (match) return match[1] ?? null;
  if (/^\/(?:open|uc|download)\/?$/.test(path)) {
    const ids = url.searchParams.getAll('id');
    return ids.length === 1 ? (ids[0] ?? null) : null;
  }
  return null;
}

function notionIds(url: URL): string[] | null {
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments.at(-1);
  const match = last ? NOTION_ID.exec(last) : null;
  const primary = match?.[1] ? normalizeNotionId(match[1]) : null;
  if (!primary) return null;
  // A query can open another page (for example ?p=<id>); it can only narrow access.
  const extra = url.searchParams.getAll('p').map((id) => normalizeNotionId(id));
  if (extra.some((id) => id === null)) return null;
  return [primary, ...(extra as string[])];
}

/** Whether a destination is a reference to a masked service that the grants do not allow. */
function isDisallowed(raw: string, services: readonly Service[], grants: CrossServiceGrants) {
  const decoded = decodeEntities(raw);
  const url = parseCandidate(decoded);
  const service = url ? serviceOf(url) : null;
  if (!url || !service) {
    // An unparsable destination or a wrapper (such as a redirect URL) that names a service.
    return mentionsMaskedService(decoded, services);
  }
  if (!services.includes(service)) {
    // A same-service URL must not smuggle a foreign one inside its query or fragment.
    return mentionsMaskedService(`${url.search}${url.hash}`, services);
  }
  if (url.username || url.password) return true;
  const rest = safeDecode(`${url.pathname}${url.search}${url.hash}`);
  if (mentionsMaskedService(rest, services)) return true;
  if (service === 'gdrive') {
    const id = driveId(url);
    return !id || id === 'root' || !DRIVE_ID.test(id) || !grants.gdrive.has(id);
  }
  const ids = notionIds(url);
  return !ids || ids.some((id) => !grants.notion.has(id));
}

function mentionsMaskedService(value: string, services: readonly Service[]): boolean {
  const text = safeDecode(decodeEntities(value));
  if (services.includes('gdrive') && /(?:drive|docs|sheets|slides)\.google\.com/i.test(text)) {
    return true;
  }
  return services.includes('notion') && /(?:^|[^a-z0-9-]|\.)notion\.(?:so|com|site)\b/i.test(text);
}

const MARKDOWN_LINK =
  /!?\[((?:[^[\]\\]|\\.|\[(?:[^[\]\\]|\\.){0,512}\]){0,2048})\]\(\s*(<[^>]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const MARKDOWN_DEFINITION = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(<[^>\n]*>|\S+)[^\n]*$/gm;
// Bounded so that unclosed tags or brackets cannot make a scan quadratic.
const HTML_ANCHOR = /<a\b[^>]{0,4096}>[\s\S]{0,16384}?<\/a\s*>/gi;
const HTML_TAG = /<[a-z][a-z0-9-]{0,64}\b[^>]{0,4096}>/gi;
const ATTRIBUTE = /[\s/]([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/g;
const BARE_URL =
  /(?<![A-Za-z0-9+.-])(?:[a-z][a-z0-9+.-]{0,31}:\/\/|\/\/)?(?:[^\s/?#<>"'`@[\]()]{1,256}@)?(?:[a-z0-9-]+\.)+[a-z]{2,}\.?(?::\d+)?(?:[/?#][^\s<>"'`]*)?/gi;
const TRAILING = /[.,;:!?)\]}*>]+$/;

function maskTag(tag: string, services: readonly Service[], grants: CrossServiceGrants): boolean {
  for (const [, , quoted = ''] of tag.matchAll(ATTRIBUTE)) {
    const value = quoted.replace(/^["']|["']$/g, '');
    if (isDisallowed(value, services, grants)) return true;
  }
  return false;
}

/** Masks disallowed cross-service references in one string. */
export function maskCrossServiceText(
  text: string,
  services: readonly Service[],
  grants: CrossServiceGrants,
): string {
  if (!services.length || !mentionsMaskedService(text, services)) return text;
  let output = text.replace(HTML_ANCHOR, (anchor) =>
    maskTag(anchor.slice(0, anchor.indexOf('>') + 1), services, grants) ? MASKED : anchor,
  );
  output = output.replace(HTML_TAG, (tag) => (maskTag(tag, services, grants) ? MASKED : tag));
  output = output.replace(MARKDOWN_LINK, (link, _label: string, destination: string) =>
    isDisallowed(destination.replace(/^<|>$/g, ''), services, grants) ? MASKED : link,
  );
  output = output.replace(MARKDOWN_DEFINITION, (line, destination: string) =>
    isDisallowed(destination.replace(/^<|>$/g, ''), services, grants) ? MASKED : line,
  );
  output = output.replace(BARE_URL, (candidate: string) => {
    const trailing = TRAILING.exec(candidate)?.[0] ?? '';
    const url = candidate.slice(0, candidate.length - trailing.length);
    return isDisallowed(url, services, grants) ? `${MASKED}${trailing}` : candidate;
  });
  return output;
}

/** Masks disallowed cross-service references in every string, key and value of a JSON value. */
export function maskCrossServiceValue(
  value: unknown,
  services: readonly Service[],
  grants: CrossServiceGrants,
): unknown {
  if (typeof value === 'string') return maskCrossServiceText(value, services, grants);
  if (Array.isArray(value))
    return value.map((item) => maskCrossServiceValue(item, services, grants));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(result, maskCrossServiceText(key, services, grants), {
        value: maskCrossServiceValue(item, services, grants),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  return value;
}
