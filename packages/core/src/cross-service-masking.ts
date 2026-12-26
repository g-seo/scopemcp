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

const NAMED_ENTITIES: Record<string, string> = {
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
/** HTML decodes only these legacy names without a semicolon; '&num=1' is a query parameter. */
const LEGACY_ENTITIES = ['amp', 'lt', 'gt', 'quot'];

/**
 * Decodes the character references a renderer would decode. Callers judge both the raw and the
 * decoded form (see isDisallowed), so a decoding that differs from a renderer cannot hide a part.
 */
function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z]+)(;?)/gi,
    (match, entity: string, semicolon: string) => {
      const lower = entity.toLowerCase();
      let code: number | undefined;
      if (lower.startsWith('#x')) code = Number.parseInt(lower.slice(2), 16);
      else if (lower.startsWith('#')) code = Number.parseInt(lower.slice(1), 10);
      else if (semicolon) return NAMED_ENTITIES[lower] ?? match;
      else {
        // In text, HTML decodes a legacy name even when letters follow it ('&ampp=' is '&p=').
        const legacy = LEGACY_ENTITIES.find((name) => lower.startsWith(name));
        return legacy ? `${NAMED_ENTITIES[legacy]}${entity.slice(legacy.length)}` : match;
      }
      return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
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

const ID_PARAMETER = /(?:^|[?#&;])\s*id\s*(?=[=&#;]|$)/gi;

function idParameterCount(url: URL): number {
  return [...safeDecode(`${url.search}${url.hash}`).matchAll(ID_PARAMETER)].length;
}

/** A path ID combined with any query or fragment ID parameter is ambiguous. */
function driveId(url: URL): string | null {
  const path = url.pathname;
  const match =
    /^\/(?:file|document|spreadsheets|presentation|forms|drawings)(?:\/u\/\d+)?\/d\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(
      path,
    ) ?? /^\/drive(?:\/u\/\d+)?\/folders\/([A-Za-z0-9_-]+)\/?$/.exec(path);
  if (match) return idParameterCount(url) === 0 ? (match[1] ?? null) : null;
  if (/^\/(?:open|uc|download)\/?$/.test(path)) {
    const ids = url.searchParams.getAll('id');
    return ids.length === 1 && idParameterCount(url) === 1 ? (ids[0] ?? null) : null;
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

/**
 * Whether a destination is a reference to a masked service that the grants do not allow. Both the
 * raw text and its entity-decoded form are judged, and either one being disallowed is enough, so
 * neither an over-eager nor a missed decoding can hide a denied part of the URL.
 */
function isDisallowed(raw: string, services: readonly Service[], grants: CrossServiceGrants) {
  const decoded = decodeEntities(raw);
  return (
    isDisallowedForm(raw, services, grants) ||
    (decoded !== raw && isDisallowedForm(decoded, services, grants))
  );
}

function isDisallowedForm(
  decoded: string,
  services: readonly Service[],
  grants: CrossServiceGrants,
): boolean {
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

/** Built from DRIVE_HOSTS so the quick mention check covers every host serviceOf recognizes. */
const DRIVE_MENTION = new RegExp(
  [...DRIVE_HOSTS].map((host) => host.replace(/\./g, '\\.')).join('|'),
  'i',
);
const NOTION_MENTION = /(?:^|[^a-z0-9-]|\.)notion\.(?:so|com|site)\b/i;

/** Characters a CommonMark backslash escape applies to. */
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const MARKDOWN_ESCAPE = /\\[!-/:-@[-`{-~]/;

/** Whether the text, as written or as a Markdown renderer shows it, names a masked service. */
function mentionsMaskedService(value: string, services: readonly Service[]): boolean {
  const mentions = (form: string) => {
    const text = safeDecode(decodeEntities(form));
    if (services.includes('gdrive') && DRIVE_MENTION.test(text)) return true;
    return services.includes('notion') && NOTION_MENTION.test(text);
  };
  return mentions(value) || (MARKDOWN_ESCAPE.test(value) && mentions(unescapeMarkdown(value)));
}

// Quoted attribute values may contain '>', so they are matched as a whole. A tag body stops at
// an unquoted '<' and an anchor label at the next anchor, so overlapping attempts on unclosed
// markup do not rescan the same text and the scan stays linear. The anchor tag name must end at
// whitespace, '/' or '>', so custom elements such as <a-icon> are label content.
const TAG_BODY = `(?:[^<>"']|"[^"]{0,4096}"|'[^']{0,4096}'){0,4096}`;
const HTML_ANCHOR = new RegExp(
  `<a(?=[\\s/>])(${TAG_BODY})>(?:(?!<a[\\s/>])[\\s\\S]){0,16384}?<\\/a\\s*>`,
  'gi',
);
const HTML_TAG = new RegExp(`<[a-z][a-z0-9-]{0,64}\\b${TAG_BODY}>`, 'gi');
const ATTRIBUTE = /[\s/]([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/g;
/**
 * Bare URLs stop at characters that are not valid in a URL (RFC 3986), such as '|' in a Markdown
 * table. Unicode letters, marks and digits (IRI paths and queries, such as Korean Notion slugs)
 * are part of the URL; Unicode spaces and punctuation end it. A scheme inside the path, query or
 * fragment does not start a second URL: a renderer links the whole run, so it is judged as one.
 */
const BARE_URL =
  /(?<![A-Za-z0-9+.-])(?:[a-z][a-z0-9+.-]{0,31}:\/\/|\/\/)?(?:[^\s/?#<>"'`@[\]()|{}^\\]{1,256}@)?(?:[a-z0-9-]+\.)+[a-z]{2,}\.?(?::\d+)?(?:[/?#][A-Za-z0-9\-._~:/?#@!$&'()*+,;=%\p{L}\p{M}\p{N}]*)?/giu;
const TRAILING = /[.,;:!?)\]}*>']+$/;

function maskTag(tag: string, services: readonly Service[], grants: CrossServiceGrants): boolean {
  for (const [, , quoted = ''] of tag.matchAll(ATTRIBUTE)) {
    const value = quoted.replace(/^["']|["']$/g, '');
    if (isDisallowed(value, services, grants)) return true;
  }
  return false;
}

// --- Markdown (CommonMark) links, images, reference links and definitions ---

/** Upper bounds per destination or title, and for reference labels (CommonMark: 999). */
const MAX_DESTINATION = 8192;
const MAX_TITLE = 8192;
const MAX_LABEL = 999;
/** A line ending that does not start a blank line (a line with only quote markers is blank). */
const LINE_BREAK = String.raw`\r?\n(?![ \t>]*(?:\r?\n|$))`;
/** Container markers at the start of a definition line: block quotes and list items. */
const CONTAINER = String.raw`(?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*`;
/** The prefix of a continuation line inside the same containers (quote markers, indentation). */
const CONTINUATION = String.raw`${LINE_BREAK}[ \t]*(?:>[ \t]*)*`;
const LABEL_SOURCE = String.raw`(?:[^[\]\\\r\n]|\\[\s\S]|${LINE_BREAK}){1,999}`;
const TITLE_SOURCE = String.raw`"(?:[^"\\]|\\[\s\S]){0,8192}"|'(?:[^'\\]|\\[\s\S]){0,8192}'|\((?:[^()\\]|\\[\s\S]){0,8192}\)`;
/**
 * A link reference definition, also inside block quotes and list items. The destination may start
 * on the next line, and an optional title may follow on the same or the next line, but a
 * definition never crosses a blank line. Indentation that would make it a code block is accepted
 * too, so such text is masked rather than missed.
 */
const MARKDOWN_DEFINITION = new RegExp(
  String.raw`^${CONTAINER}\[(${LABEL_SOURCE})\]:[ \t]*(?:${CONTINUATION})?(<(?:[^<>\\\r\n]|\\.){0,8192}>|[^\s<][^\s]{0,8191})(?:(?:[ \t]+|[ \t]*${CONTINUATION})(?:${TITLE_SOURCE}))?[ \t]*(?=\r?\n|$)`,
  'gmd',
);

type Region = { start: number; end: number; mask: boolean };
interface Construct {
  start: number;
  end: number;
  denied: boolean;
}

/**
 * CommonMark reference labels match case-insensitively with collapsed whitespace. Quote markers
 * that continue a label onto the next line belong to the container, not to the label.
 */
function referenceKey(label: string): string {
  return label
    .replace(/\r?\n[ \t>]*/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Removes CommonMark backslash escapes so the destination is judged as a renderer sees it. */
function unescapeMarkdown(value: string): string {
  return value.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/** Skips spaces and tabs, and at most one line ending followed by spaces and tabs. */
function skipSpace(text: string, start: number): number {
  let k = start;
  while (text[k] === ' ' || text[k] === '\t') k++;
  if (text[k] === '\r' && text[k + 1] === '\n') k += 2;
  else if (text[k] === '\n') k++;
  else return k;
  while (text[k] === ' ' || text[k] === '\t') k++;
  return k;
}

/**
 * Parses an inline link suffix '(destination "title")' that starts at `open` (a '(' directly after
 * the closing bracket). Returns the exact end and destination bounds, or null. `budget` counts
 * scanned characters so that adversarial input cannot make the scan quadratic.
 */
function parseInlineSuffix(
  text: string,
  open: number,
  budget: { left: number },
): { end: number; destStart: number; destEnd: number; destination: string } | null {
  let k = skipSpace(text, open + 1);
  let destStart = k;
  let destEnd: number;
  let destination: string;
  if (text[k] === '<') {
    let j = k + 1;
    for (; j < text.length && j - k <= MAX_DESTINATION; j++) {
      const c = text[j];
      if (c === '\\') j++;
      else if (c === '>' || c === '<' || c === '\n' || c === '\r') break;
    }
    budget.left -= j - k;
    if (text[j] !== '>') return null;
    destStart = k;
    destEnd = j + 1;
    destination = text.slice(k + 1, j);
    k = j + 1;
  } else {
    let depth = 0;
    let j = k;
    for (; j < text.length && j - k <= MAX_DESTINATION; j++) {
      const c = text[j] ?? '';
      if (c === '\\' && j + 1 < text.length) j++;
      else if (c <= ' ' || c === '\u007f') break;
      else if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) break;
        depth--;
      }
    }
    budget.left -= j - k;
    if (depth !== 0 || j - k > MAX_DESTINATION) return null;
    destEnd = j;
    destination = text.slice(k, j);
    k = j;
  }
  const afterDestination = k;
  k = skipSpace(text, k);
  const opener = text[k];
  if (k > afterDestination && (opener === '"' || opener === "'" || opener === '(')) {
    const close = opener === '(' ? ')' : opener;
    let j = k + 1;
    for (; j < text.length && j - k <= MAX_TITLE; j++) {
      const c = text[j];
      if (c === '\\') j++;
      else if (c === close || (opener === '(' && c === '(')) break;
    }
    budget.left -= j - k;
    if (text[j] !== close) return null;
    k = skipSpace(text, j + 1);
  }
  if (text[k] !== ')') return null;
  return { end: k + 1, destStart, destEnd, destination };
}

/** Parses a reference label '[ref]' at `open`; returns its end and raw text, or null. */
function parseReferenceLabel(
  text: string,
  open: number,
  budget: { left: number },
): { end: number; label: string } | null {
  let j = open + 1;
  for (; j < text.length && j - open <= MAX_LABEL + 1; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === '[') break;
    else if (c === ']') break;
  }
  budget.left -= j - open;
  if (text[j] !== ']' || j - open - 1 > MAX_LABEL) return null;
  return { end: j + 1, label: text.slice(open + 1, j) };
}

/**
 * Finds Markdown constructs whose destination names a masked service and decides each one. It
 * returns ordered, non-overlapping regions: masked regions replace a whole denied construct
 * (label, destination and title) with MASKED, and kept regions are approved destinations that
 * the bare-URL pass must not rescan. Everything else is left to the bare-URL pass.
 *
 * Brackets are matched with an explicit stack in one pass (no recursion, no fixed nesting
 * depth). A construct nested in another one makes the outer one denied when either is denied.
 */
function markdownRegions(
  text: string,
  services: readonly Service[],
  grants: CrossServiceGrants,
): Region[] {
  const disallowed = (destination: string) =>
    isDisallowed(unescapeMarkdown(destination), services, grants);
  const regions: Region[] = [];
  const definitions: Region[] = [];
  const deniedKeys = new Set<string>();
  const definedKeys = new Set<string>();
  for (const match of text.matchAll(MARKDOWN_DEFINITION)) {
    const [whole, label = '', rawDestination = ''] = match;
    const lineStart = match.index ?? 0;
    const labelStart = (match.indices?.[1]?.[0] ?? lineStart + 1) - 1;
    // Container markers stay; plain indentation belongs to the masked definition.
    const prefix = text.slice(lineStart, labelStart);
    const start = /^[ \t]*$/.test(prefix) ? lineStart : labelStart;
    const end = lineStart + whole.length;
    const destinationIndex = match.indices?.[2]?.[0] ?? start;
    const destination = rawDestination.replace(/^<([\s\S]*)>$/, '$1');
    const key = referenceKey(label);
    if (!key) continue;
    definedKeys.add(key);
    const denied = disallowed(destination);
    if (denied) deniedKeys.add(key);
    definitions.push(
      denied
        ? { start, end, mask: true }
        : { start: destinationIndex, end: destinationIndex + rawDestination.length, mask: false },
    );
    // The bracket scan skips the whole definition, whatever the decision.
    regions.push({ start, end, mask: false });
  }
  const skipped = regions.splice(0);

  const budget = { left: 32 * text.length + 65_536 };
  const openers: { at: number; image: boolean }[] = [];
  const constructs: Construct[] = [];
  const keeps: Region[] = [];
  let skipIndex = 0;
  let escaped = -1;
  let exhaustedAt = -1;

  // Code spans bind tighter than links, so brackets inside them are label text. Closing backtick
  // runs are found through per-length position lists with forward-only cursors (linear time).
  const backtickRuns = new Map<number, { at: number[]; next: number }>();
  if (text.includes('`')) {
    for (const run of text.matchAll(/`+/g)) {
      const length = run[0].length;
      const entry = backtickRuns.get(length) ?? { at: [], next: 0 };
      entry.at.push(run.index ?? 0);
      backtickRuns.set(length, entry);
    }
  }
  /** The end of the code span opened by the backtick run at `i`, or of the literal run. */
  const skipCode = (i: number): number => {
    let length = 0;
    while (text[i + length] === '`') length++;
    const runs = backtickRuns.get(length);
    if (runs) {
      while (runs.next < runs.at.length && (runs.at[runs.next] ?? 0) < i + length) runs.next++;
      const close = runs.at[runs.next];
      if (close !== undefined) return close + length;
    }
    return i + length;
  };

  const finish = (start: number, end: number, denied: boolean) => {
    let nestedDenied = denied;
    while (constructs.length && (constructs.at(-1)?.start ?? -1) >= start) {
      nestedDenied = (constructs.pop() as Construct).denied || nestedDenied;
    }
    constructs.push({ start, end, denied: nestedDenied });
  };

  for (let i = 0; i < text.length; i++) {
    const definition = skipped[skipIndex];
    if (definition && i >= definition.start) {
      i = definition.end - 1;
      skipIndex++;
      continue;
    }
    if (budget.left <= 0) {
      exhaustedAt = i;
      break;
    }
    const c = text[i];
    if (c === '\\') {
      escaped = i + 1;
      i++;
      continue;
    }
    if (c === '`') {
      i = skipCode(i) - 1;
      continue;
    }
    if (c === '[') {
      openers.push({ at: i, image: i > 0 && text[i - 1] === '!' && escaped !== i - 1 });
      continue;
    }
    if (c !== ']') continue;
    const opener = openers.pop();
    if (!opener) continue;
    const start = opener.image ? opener.at - 1 : opener.at;
    // Reference keys are at most MAX_LABEL long, so longer labels are never normalized.
    const labelText = i - opener.at - 1 <= MAX_LABEL ? text.slice(opener.at + 1, i) : null;
    if (text[i + 1] === '(') {
      const suffix = parseInlineSuffix(text, i + 1, budget);
      if (suffix) {
        const denied = disallowed(suffix.destination);
        if (!denied) keeps.push({ start: suffix.destStart, end: suffix.destEnd, mask: false });
        finish(start, suffix.end, denied);
        i = suffix.end - 1;
        continue;
      }
    }
    // Full [text][ref] (also with whitespace between, as some renderers allow) and collapsed
    // [ref][] references.
    const next = skipSpace(text, i + 1);
    if (text[next] === '[') {
      const reference = parseReferenceLabel(text, next, budget);
      const raw = reference && (reference.label || labelText);
      if (reference && raw) {
        const key = referenceKey(raw);
        if (definedKeys.has(key)) {
          let end = reference.end;
          let denied = deniedKeys.has(key);
          // '[x] [Plan](url)' is an inline link in CommonMark and a reference followed by text
          // in other renderers. Judge both readings and keep the approved destination verbatim.
          const suffix =
            reference.label && text[end] === '(' ? parseInlineSuffix(text, end, budget) : null;
          if (suffix) {
            const inlineDenied = disallowed(suffix.destination);
            if (!inlineDenied)
              keeps.push({ start: suffix.destStart, end: suffix.destEnd, mask: false });
            denied ||= inlineDenied;
            end = suffix.end;
          }
          finish(start, end, denied);
          i = end - 1;
          continue;
        }
      }
    }
    // Shortcut [ref] references.
    if (labelText !== null) {
      const key = referenceKey(labelText);
      if (definedKeys.has(key)) finish(start, i + 1, deniedKeys.has(key));
    }
  }

  for (const construct of constructs) {
    if (construct.denied) regions.push({ start: construct.start, end: construct.end, mask: true });
  }
  regions.push(...definitions);
  // Drop approved destinations nested inside a masked construct (one sweep; both are ordered).
  const masked = regions.filter(({ mask }) => mask).sort((x, y) => x.start - y.start);
  let m = 0;
  for (const keep of keeps) {
    while (m < masked.length && (masked[m]?.end ?? 0) <= keep.start) m++;
    const cover = masked[m];
    if (!cover || keep.start < cover.start) regions.push(keep);
  }
  regions.sort((x, y) => x.start - y.start);
  if (exhaustedAt >= 0) {
    // Fail closed on input too large or adversarial to scan: mask the unscanned rest, starting
    // at the earliest pending label, when it names a masked service.
    const from = Math.min(exhaustedAt, openers[0]?.at ?? exhaustedAt);
    if (mentionsMaskedService(text.slice(from), services)) {
      const kept = regions.filter(({ end }) => end <= from);
      kept.push({ start: from, end: text.length, mask: true });
      return kept;
    }
  }
  return regions;
}

/** Spans [start, end) of disallowed bare URLs in `view`, without trailing punctuation. */
function disallowedUrlSpans(
  view: string,
  services: readonly Service[],
  grants: CrossServiceGrants,
): [number, number][] {
  const spans: [number, number][] = [];
  for (const match of view.matchAll(BARE_URL)) {
    const candidate = match[0];
    const trailing = TRAILING.exec(candidate)?.[0] ?? '';
    const url = candidate.slice(0, candidate.length - trailing.length);
    const start = match.index ?? 0;
    if (url && isDisallowed(url, services, grants)) spans.push([start, start + url.length]);
  }
  return spans;
}

/**
 * Masks disallowed bare URLs. The text is judged as written and, when it has Markdown backslash
 * escapes, as a renderer shows it (for example 'drive\\.google.com'); a URL disallowed in either
 * view is masked, and overlapping spans become one MASKED.
 */
function maskBareUrls(text: string, services: readonly Service[], grants: CrossServiceGrants) {
  if (!mentionsMaskedService(text, services)) return text;
  const spans = disallowedUrlSpans(text, services, grants);
  if (MARKDOWN_ESCAPE.test(text)) {
    // The unescaped view, with the source index of each of its characters.
    let plain = '';
    const source: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\' && ESCAPABLE.test(text[i + 1] ?? '')) i++;
      source.push(i);
      plain += text[i];
    }
    for (const [start, end] of disallowedUrlSpans(plain, services, grants)) {
      // Include the backslash of an escaped first character.
      spans.push([start === 0 ? 0 : (source[start - 1] ?? 0) + 1, (source[end - 1] ?? 0) + 1]);
    }
    spans.sort((x, y) => x[0] - y[0]);
  }
  if (!spans.length) return text;
  let result = '';
  let position = 0;
  for (const [start, end] of spans) {
    if (end <= position) continue;
    if (start >= position) result += `${text.slice(position, start)}${MASKED}`;
    position = end;
  }
  return result + text.slice(position);
}

/** Masks disallowed cross-service references in one string. */
export function maskCrossServiceText(
  text: string,
  services: readonly Service[],
  grants: CrossServiceGrants,
): string {
  if (!services.length || !mentionsMaskedService(text, services)) return text;
  let output = text.replace(HTML_ANCHOR, (anchor, attributes: string) =>
    maskTag(` ${attributes}`, services, grants) ? MASKED : anchor,
  );
  output = output.replace(HTML_TAG, (tag) => (maskTag(tag, services, grants) ? MASKED : tag));
  // Markdown decisions apply to exact source spans. Approved destinations are copied verbatim and
  // never rescanned; all other text, including approved labels and titles, gets the bare-URL pass.
  let result = '';
  let position = 0;
  for (const { start, end, mask } of markdownRegions(output, services, grants)) {
    if (start < position) continue;
    result += maskBareUrls(output.slice(position, start), services, grants);
    result += mask ? MASKED : output.slice(start, end);
    position = end;
  }
  return result + maskBareUrls(output.slice(position), services, grants);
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
    const entries = Object.entries(value).map(
      ([key, item]) => [key, maskCrossServiceText(key, services, grants), item] as const,
    );
    // Unchanged keys keep their names. A masked key that collides with another key gets the
    // first free ordinal suffix ('[masked] (2)'), so no value is silently overwritten.
    const used = new Set(entries.filter(([key, masked]) => key === masked).map(([key]) => key));
    const nextSuffix = new Map<string, number>();
    const result: Record<string, unknown> = {};
    for (const [key, masked, item] of entries) {
      let name = masked;
      if (key !== masked) {
        let n = nextSuffix.get(masked) ?? 2;
        while (used.has(name)) name = `${masked} (${n++})`;
        nextSuffix.set(masked, n);
        used.add(name);
      }
      Object.defineProperty(result, name, {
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
