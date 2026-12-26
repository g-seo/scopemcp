import { idFromDriveUrl, isConcreteDriveId } from './drive-format.js';
import type { DriveRule, MembershipProof } from './membership.js';

export const MASK = '[masked]';

// Bare text is checked in runs between whitespace and angle brackets, which never appear
// unencoded in a URL. A leaking run is masked whole, including its parentheses and quotes.
const URL_TOKEN = /[^\s<>]+/g;
// One Drive host occurrence. Several can hide in one URL, joined or nested in its query. It must
// start at a host label boundary, which also keeps the scan linear on long words.
const DRIVE_HOST =
  /(?<![a-z0-9-])(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){0,8}(?:drive|docs|sheets|slides)\.google\.com\b/gi;
// The text after a host occurrence that is scanned for IDs, and the part parsed as its URL.
const SEGMENT_TEXT = /^[^\s<>]*/;
const URL_TEXT = /^[^\s<>"'`]*/;
// Every ID a Drive URL could name, in its path or in any id parameter, wherever it appears.
const PATH_ID = /\/(?:d|folders)\/([A-Za-z0-9_-]+)/g;
const QUERY_ID = /[?&#;]id=([A-Za-z0-9_-]+)/gi;

// A label may hold one level of balanced brackets. As in CommonMark, an unmatched '[' starts a
// new label, which also keeps the scan linear.
const LABEL = String.raw`(?:\\.|[^[\]\\]|\[(?:\\.|[^[\]\\])*\])*`;
const TITLE = String.raw`(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))`;
// A non-empty destination, with one level of balanced parentheses, and an optional title.
const DESTINATION = String.raw`(?:<(?:\\.|[^<>\\\r\n])*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))+)`;
const MARKDOWN_LINK = new RegExp(
  String.raw`!?\[${LABEL}\]\(\s*(?:${DESTINATION}(?:\s+${TITLE})?\s*)?\)`,
  'g',
);
// An inline link the pattern above cannot close, checked to the end of its line.
const OPEN_MARKDOWN_LINK = new RegExp(String.raw`!?\[${LABEL}\]\([^\r\n]*`, 'g');
// A definition's destination may start on the next line, and its title may follow on another.
const REFERENCE_DEFINITION = new RegExp(
  String.raw`^[ \t]{0,3}\[((?:\\.|[^[\]\\])+)\]:[ \t]*(?:\r?\n[ \t]*)?(?:<(?:\\.|[^<>\\\r\n])*>|\S+)(?:[ \t]*(?:\r?\n[ \t]*)?${TITLE})?[^\r\n]*$`,
  'gm',
);
const REFERENCE_LINK = new RegExp(String.raw`!?\[(${LABEL})\][ \t]?\[((?:\\.|[^[\]\\])*)\]`, 'g');
const SHORTCUT_REFERENCE = new RegExp(String.raw`!?\[(${LABEL})\](?![(\[:])`, 'g');
const HTML_ANCHOR = /<a\b([^>]*?)>[\s\S]*?<\/a\s*>/gi;
const ANGLE_LINK = /<((?:[a-z][a-z0-9+.-]*:)?[^\s<>]+)>/gi;

const ASCII_ESCAPE = /%([0-7][0-9a-f])/gi;
const ESCAPE_RUN = /(?:%[0-9a-f]{2})+/gi;
const MAX_DECODE_ROUNDS = 3;
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  period: '.',
  colon: ':',
  sol: '/',
  bsol: '\\',
  quest: '?',
  equals: '=',
  num: '#',
  percnt: '%',
  lpar: '(',
  rpar: ')',
  commat: '@',
};
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));?/gi;
// Escapes or references that remain after the last decoding round could still hide a URL.
const LEFTOVER = new RegExp(
  String.raw`%[0-7][0-9a-f]|&(?:#\d|#x[0-9a-f]|(?:${Object.keys(NAMED_ENTITIES).join('|')})(?![a-z]))`,
  'i',
);
// Ideographic and fullwidth full stops separate host labels like '.' does.
const UNICODE_DOTS = /[\u3002\uff0e\uff61]/g;

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (entity, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    const code = Number.parseInt(decimal ?? hex ?? '', decimal ? 10 : 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** Resolves character references and Unicode host dots. Used only to inspect, never to output. */
function normalizeView(text: string): string {
  return decodeEntities(text).normalize('NFKC').replace(UNICODE_DOTS, '.');
}

/** One percent-decoding round. A malformed escape, such as a literal '5%', keeps the others. */
function decodeRound(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(ESCAPE_RUN, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(ASCII_ESCAPE, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
  }
}

/**
 * The raw text and each normalized and decoded form of it, up to three decoding levels. Every
 * form is inspected, because decoding can rewrite query boundaries. Null means deeper encoding
 * remains, which cannot be verified.
 */
function views(text: string): string[] | null {
  const list = [text];
  let current = normalizeView(text);
  if (current !== text) list.push(current);
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = normalizeView(decodeRound(current));
    if (next === current) return list;
    list.push(next);
    current = next;
  }
  return LEFTOVER.test(current) ? null : list;
}

function trimUrl(text: string): string {
  let current = text;
  for (;;) {
    // Sentence punctuation and unbalanced closing brackets after a bare URL are not part of it.
    let next = current.replace(/[.,;:!?]+$/, '');
    const count = (char: string) => next.split(char).length - 1;
    if (next.endsWith(')') && count(')') > count('(')) next = next.slice(0, -1);
    if (next.endsWith(']') && count(']') > count('[')) next = next.slice(0, -1);
    if (next === current) return current;
    current = next;
  }
}

/** The exact ID of one Drive URL occurrence, or null if it cannot be parsed to a concrete ID. */
function linkedId(text: string): string | null {
  const trimmed = trimUrl(text);
  const absolute = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = URL.parse(absolute.replace(/^http:/i, 'https:'));
  const id = url ? idFromDriveUrl(url) : null;
  return isConcreteDriveId(id) ? id : null;
}

/**
 * True when any form of the text names a Drive ID that is not permitted, or when a Drive
 * reference cannot be resolved to a concrete ID in its fully decoded form.
 */
function leaks(text: string, permitted: ReadonlySet<string>): boolean {
  const forms = views(text);
  if (!forms) return true;
  const last = forms.length - 1;
  return forms.some((form, index) => {
    const starts = [...form.matchAll(DRIVE_HOST)].map((match) => match.index);
    // Check each host occurrence up to the next one, so an approved URL cannot carry another.
    return starts.some((start, position) => {
      const rest = form.slice(start, starts[position + 1] ?? form.length);
      const segment = SEGMENT_TEXT.exec(rest)?.[0] ?? '';
      const candidates = [...segment.matchAll(PATH_ID), ...segment.matchAll(QUERY_ID)];
      if (candidates.some(([, id]) => isConcreteDriveId(id) && !permitted.has(id))) return true;
      const id = linkedId(URL_TEXT.exec(segment)?.[0] ?? '');
      if (id !== null) return !permitted.has(id);
      // An earlier form may not parse, for example with an encoded path separator.
      return index === last;
    });
  });
}

function referenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Masks every Drive, Docs, Sheets and Slides reference whose exact ID is outside `permitted`.
 * Links are masked with their labels. Unrelated links and permitted references are kept.
 */
export function maskDriveText(text: string, permitted: ReadonlySet<string>): string {
  // Reference-style links keep their label away from the URL, so collect leaking labels first.
  const leakingLabels = new Set<string>();
  for (const [definition, label = ''] of text.matchAll(REFERENCE_DEFINITION)) {
    if (leaks(definition, permitted)) leakingLabels.add(referenceLabel(label));
  }
  // Mask links that can span lines before definitions, whose replacement could otherwise remove
  // their closing syntax. A link is masked whole when its label, target or title leaks.
  const whole = (link: string) => (leaks(link, permitted) ? MASK : link);
  return text
    .replace(MARKDOWN_LINK, whole)
    .replace(OPEN_MARKDOWN_LINK, whole)
    .replace(HTML_ANCHOR, whole)
    .replace(REFERENCE_LINK, (link, label: string, reference: string) =>
      leakingLabels.has(referenceLabel(reference || label)) ? MASK : link,
    )
    .replace(SHORTCUT_REFERENCE, (link, label: string) =>
      leakingLabels.has(referenceLabel(label)) ? MASK : link,
    )
    .replace(REFERENCE_DEFINITION, whole)
    .replace(ANGLE_LINK, (link, url: string) => (leaks(url, permitted) ? MASK : link))
    .replace(URL_TOKEN, whole);
}

/** IDs that a response may reference: the approved boundaries and the verified chain. */
export function permittedIds(rules: DriveRule[], ...proofs: MembershipProof[]): Set<string> {
  return new Set([
    ...rules.map(({ resourceId }) => resourceId),
    ...proofs.flatMap(({ provenIds }) => [...provenIds]),
  ]);
}

/** A display path from the approved boundary down to the direct parent. Empty if direct. */
export function boundaryPath(proof: MembershipProof, permitted: ReadonlySet<string>): string {
  return proof.chain
    .map(({ title }) => maskDriveText(title, permitted).slice(0, 200))
    .filter(Boolean)
    .join(' / ');
}
