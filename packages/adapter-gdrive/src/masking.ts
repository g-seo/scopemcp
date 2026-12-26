import { idFromDriveUrl, isConcreteDriveId } from './drive-format.js';
import type { DriveRule, MembershipProof } from './membership.js';

export const MASK = '[masked]';

/*
 * Masking works in two steps. First, it finds the extent of every link-like unit: inline links,
 * reference links and their definitions, HTML anchors, angle links and bare URL tokens. Each
 * scanner may overshoot the real CommonMark or HTML extent but never stops short of it. Second,
 * it inspects each unit in every raw, decoded and normalized form and masks it whole if any form
 * names a Drive ID outside the permitted set.
 */

// Bare text is checked in runs between whitespace and angle brackets, which never appear
// unencoded in a URL. A leaking run is masked whole, including its parentheses and quotes.
const URL_TOKEN = /[^\s<>]+/g;
const ANGLE_LINK = /<[^\s<>]+>/g;
// One Drive host occurrence. Several can hide in one URL, joined or nested in its query. It must
// start at a host label boundary, which also keeps the scan linear on long words.
const DRIVE_HOST =
  /(?<![a-z0-9-])(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){0,8}(?:drive|docs|sheets|slides)\.google\.com\b/gi;
const URL_TEXT = /^[^\s<>"'`]*/;
// Every ID a Drive URL could name, in its path or in any id parameter, wherever it appears.
const PATH_ID = /\/(?:d|folders)\/([A-Za-z0-9_-]+)/g;
const QUERY_ID = /[?&#;]id=([A-Za-z0-9_-]+)/gi;
// Text that can only be Drive-related after decoding or normalization. Anything else is plain.
const NEEDS_INSPECTION = /google|[%&\\]|[^ -~]/i;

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
  tab: '\t',
  newline: '\n',
  shy: '\u00ad',
  nbsp: '\u00a0',
  zerowidthspace: '\u200b',
  zwj: '\u200d',
  zwnj: '\u200c',
};
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));?/gi;
// Escapes or references that remain after the last decoding round could still hide a URL.
const LEFTOVER = new RegExp(
  String.raw`%[0-7][0-9a-f]|&(?:#\d|#x[0-9a-f]|(?:${Object.keys(NAMED_ENTITIES).join('|')})(?![a-z]))`,
  'i',
);
// Ideographic and fullwidth full stops separate host labels like '.' does.
const UNICODE_DOTS = /[\u3002\uff0e\uff61]/g;
// URL parsers drop tabs and line breaks, and IDNA ignores soft hyphens and other invisible
// characters. Unknown named references are dropped as well, so they cannot split a host.
const IGNORED =
  /[\t\n\r\u00ad\u061c\u115f\u1160\u17b4\u17b5\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|\u034f|[\u180b-\u180f]|[\ufe00-\ufe0f]|&[a-z][a-z0-9]{1,31};/gi;

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (entity, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    const code = Number.parseInt(decimal ?? hex ?? '', decimal ? 10 : 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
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
 * The raw text and each entity-resolved and percent-decoded form of it, up to three decoding
 * levels. Every form is inspected, because decoding can rewrite query boundaries. Null means
 * deeper encoding remains, which cannot be verified.
 */
function decodedForms(text: string): string[] | null {
  const list = [text];
  let current = decodeEntities(text);
  if (current !== text) list.push(current);
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = decodeEntities(decodeRound(current));
    if (next === current) return list;
    list.push(next);
    current = next;
  }
  return LEFTOVER.test(current) ? null : list;
}

/**
 * How a URL parser may read one form: Unicode-normalized, with host dots unified and ignored
 * characters removed. A backslash is either a CommonMark escape or a path separator.
 */
function skeletons(form: string): string[] {
  const base = form.normalize('NFKC').replace(UNICODE_DOTS, '.').replace(IGNORED, '');
  return base.includes('\\')
    ? [base, base.replaceAll('\\', ''), base.replaceAll('\\', '/')]
    : [base];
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
 * True when the unit names a Drive ID that is not permitted in any of its forms, or when a Drive
 * reference in its fully decoded form cannot be resolved to a concrete ID.
 */
function leaks(unit: string, permitted: ReadonlySet<string>): boolean {
  if (!NEEDS_INSPECTION.test(unit)) return false;
  const decoded = decodedForms(unit);
  if (!decoded) return true;
  const forms = decoded.map((form) => [form, ...skeletons(form)]);
  const all = forms.flat();
  if (!all.some((form) => form.match(DRIVE_HOST))) return false;

  // Every ID that any form could name must be permitted, wherever it appears in the unit.
  for (const form of all) {
    for (const [, id] of [...form.matchAll(PATH_ID), ...form.matchAll(QUERY_ID)]) {
      if (isConcreteDriveId(id) && !permitted.has(id)) return true;
    }
  }
  const final = forms.length - 1;
  return forms.some((group, index) =>
    group.some((form) => {
      const starts = [...form.matchAll(DRIVE_HOST)].map((match) => match.index);
      return starts.some((start, position) => {
        const segment = form.slice(start, starts[position + 1] ?? form.length);
        const id = linkedId(URL_TEXT.exec(segment)?.[0] ?? '');
        if (id !== null) return !permitted.has(id);
        // An earlier form may not parse, for example with an encoded path separator.
        return index === final;
      });
    }),
  );
}

function referenceLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Paragraph bounds: runs of lines that are not blank after removing quote markers. Lines end at
 * LF, CR or CRLF, as in CommonMark.
 */
function paragraphs(text: string) {
  const lineStarts = [0];
  const lineEnds: number[] = [];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    lineEnds.push(match.index);
    lineStarts.push(match.index + match[0].length);
  }
  lineEnds.push(text.length);
  const lineEnd = (line: number) => lineEnds[line] ?? text.length;
  const blank = lineStarts.map((start, line) => /^[ \t>]*$/.test(text.slice(start, lineEnd(line))));
  const first: number[] = [];
  const last: number[] = [];
  for (let line = 0; line < lineStarts.length; line += 1) {
    first[line] = line > 0 && !blank[line - 1] && !blank[line] ? (first[line - 1] ?? line) : line;
  }
  for (let line = lineStarts.length - 1; line >= 0; line -= 1) {
    last[line] =
      line < lineStarts.length - 1 && !blank[line + 1] && !blank[line]
        ? (last[line + 1] ?? line)
        : line;
  }
  const lineOf = (index: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((lineStarts[middle] ?? 0) <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  return {
    lineOf,
    lineStart: (line: number) => lineStarts[line] ?? text.length,
    lineEnd,
    lineCount: lineStarts.length,
    start: (index: number) => lineStarts[first[lineOf(index)] ?? 0] ?? 0,
    end: (index: number) => lineEnd(last[lineOf(index)] ?? 0),
  };
}

/**
 * Finds the next unescaped occurrence of a character. The tables are built once per character, so
 * repeated lookups stay linear in the text length.
 */
function closerFinder(text: string) {
  let escaped: Uint8Array | null = null;
  const tables = new Map<string, Int32Array>();
  return (char: string, from: number): number => {
    let table = tables.get(char);
    if (!table) {
      if (!escaped) {
        escaped = new Uint8Array(text.length);
        for (let index = 1; index < text.length; index += 1) {
          escaped[index] = text[index - 1] === '\\' && !escaped[index - 1] ? 1 : 0;
        }
      }
      table = new Int32Array(text.length + 1);
      let next = -1;
      table[text.length] = -1;
      for (let index = text.length - 1; index >= 0; index -= 1) {
        if (text[index] === char && !escaped[index]) next = index;
        table[index] = next;
      }
      tables.set(char, table);
    }
    return from >= text.length ? -1 : (table[Math.max(0, from)] ?? -1);
  };
}

type FindCloser = ReturnType<typeof closerFinder>;

/**
 * The end of an inline link destination and title that starts after '('. Balanced parentheses,
 * escapes, an angle destination and quoted titles only extend it. An unclosed link runs to the
 * end of its paragraph.
 */
function inlineLinkEnd(text: string, from: number, limit: number, find: FindCloser): number {
  let depth = 1;
  let index = from;
  while (index < limit && /\s/.test(text[index] ?? '')) index += 1;
  if (text[index] === '<') {
    const close = find('>', index + 1);
    if (close !== -1 && close < limit) index = close + 1;
  }
  while (index < limit) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if ((char === '"' || char === "'") && /\s/.test(text[index - 1] ?? '')) {
      const close = find(char, index + 1);
      if (close !== -1 && close < limit) {
        index = close + 1;
        continue;
      }
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return limit;
}

// A definition label at a line start, after any block quote or list markers.
const DEFINITION_START =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(\[((?:\\.|[^[\]\\]){1,999})\]:)/gm;
const CONTAINER_PREFIX = /^(?:[ \t]*>)*[ \t]*/;

/**
 * The end of a reference definition whose ':' ends at `from`: its destination on the same or the
 * next line, and a title that starts on the destination line or the line after it.
 */
function definitionEnd(
  text: string,
  from: number,
  bounds: ReturnType<typeof paragraphs>,
  find: FindCloser,
) {
  const limit = bounds.end(from);
  const restOfLine = (index: number) => {
    const line = bounds.lineOf(index);
    return { line, end: bounds.lineEnd(line) };
  };
  // Skip to the destination, which may start on the next line after container markers.
  let index = from;
  while (index < limit && /[ \t]/.test(text[index] ?? '')) index += 1;
  let { line, end } = restOfLine(index);
  if (index >= end && line + 1 < bounds.lineCount && bounds.lineStart(line + 1) <= limit) {
    line += 1;
    end = bounds.lineEnd(line);
    const start = bounds.lineStart(line);
    index = start + (CONTAINER_PREFIX.exec(text.slice(start, end))?.[0].length ?? 0);
  }
  if (text[index] === '<') {
    const close = find('>', index + 1);
    index = close !== -1 && close < end ? close + 1 : end;
  } else {
    while (index < end && !/\s/.test(text[index] ?? '')) index += 1;
  }
  // A title may follow on the same line or start on the next one.
  while (index < end && /[ \t]/.test(text[index] ?? '')) index += 1;
  if (index >= end && line + 1 < bounds.lineCount && bounds.lineStart(line + 1) <= limit) {
    const start = bounds.lineStart(line + 1);
    const next =
      start + (CONTAINER_PREFIX.exec(text.slice(start, bounds.lineEnd(line + 1)))?.[0].length ?? 0);
    if (/["'(]/.test(text[next] ?? '')) index = next;
  }
  const opener = text[index];
  if (opener !== '"' && opener !== "'" && opener !== '(') return end;
  const close = find(opener === '(' ? ')' : opener, index + 1);
  return close !== -1 && close < limit ? bounds.lineEnd(bounds.lineOf(close)) : limit;
}

function closingTags(text: string): number[] {
  return [...text.matchAll(/<\/a\s*>/gi)].map((match) => match.index + match[0].length);
}

/**
 * Masks every Drive, Docs, Sheets and Slides reference whose exact ID is outside `permitted`.
 * Links are masked with their labels and titles. Unrelated links and permitted references are
 * kept byte for byte.
 */
export function maskDriveText(text: string, permitted: ReadonlySet<string>): string {
  const bounds = paragraphs(text);
  const ranges: [number, number][] = [];
  const check = (start: number, end: number) => {
    if (end > start && leaks(text.slice(start, end), permitted)) ranges.push([start, end]);
  };

  // Reference definitions. Their labels are collected before any reference is resolved. A
  // definition that starts inside an earlier one still records its label: it leaks if the earlier
  // one leaked or if the text it adds beyond the earlier one leaks.
  const find = closerFinder(text);
  /** True if an unescaped ']' directly followed by '(' lies in [from, to). */
  const closesLinkWithin = (from: number, to: number): boolean => {
    for (let close = find(']', from); close !== -1 && close < to; close = find(']', close + 1)) {
      if (text[close + 1] === '(') return true;
    }
    return false;
  };
  const leakingLabels = new Set<string>();
  let covered = 0;
  let coveredLeaks = false;
  for (const match of text.matchAll(DEFINITION_START)) {
    const [whole, bracket = '', label = ''] = match;
    const start = match.index + whole.length - bracket.length;
    const end = definitionEnd(text, match.index + whole.length, bounds, find);
    const leaking: boolean =
      start < covered
        ? coveredLeaks || (end > covered && leaks(text.slice(covered, end), permitted))
        : leaks(text.slice(start, end), permitted);
    coveredLeaks = leaking || (start < covered && coveredLeaks);
    covered = Math.max(covered, end);
    if (leaking) {
      leakingLabels.add(referenceLabel(label));
      ranges.push([start, end]);
    }
  }

  // Inline links and images. Each ']' closes the nearest open '[' in its paragraph, as in
  // CommonMark, so nested labels and images stay inside the enclosing link. The scanned extent of
  // a link is skipped. If that extent holds a '](' while an enclosing '[' is still open, the inner
  // link may be invalid and that ']' may close the enclosing link, so the span from the earliest
  // open '[' to the paragraph end is inspected whole.
  const openers: number[] = [];
  let paragraphEnd = -1;
  for (let index = 0; index < text.length; index += 1) {
    if (index > paragraphEnd) {
      openers.length = 0;
      paragraphEnd = bounds.end(index);
    }
    const char = text[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '[') {
      openers.push(index);
    } else if (char === ']') {
      const opener = openers.pop();
      if (opener === undefined || text[index + 1] !== '(') continue;
      let start = text[opener - 1] === '!' ? opener - 1 : opener;
      let end = inlineLinkEnd(text, index + 2, paragraphEnd, find);
      const outer = openers[0];
      if (outer !== undefined && closesLinkWithin(index + 1, end)) {
        start = text[outer - 1] === '!' ? outer - 1 : outer;
        end = paragraphEnd;
      }
      // The whole link was inspected, so its destination and title are not parsed again.
      if (leaks(text.slice(start, end), permitted)) ranges.push([start, end]);
      index = end - 1;
    }
  }

  // Full, collapsed and shortcut references to a leaking definition. This pass also reads the text
  // inside inline links, so a reference after an unclosed link is still found.
  if (leakingLabels.size > 0) {
    paragraphEnd = -1;
    for (let index = 0; index < text.length; index += 1) {
      if (index > paragraphEnd) {
        openers.length = 0;
        paragraphEnd = bounds.end(index);
      }
      const char = text[index];
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === '[') {
        openers.push(index);
        continue;
      }
      if (char !== ']') continue;
      const opener = openers.pop();
      if (opener === undefined) continue;
      const start = text[opener - 1] === '!' ? opener - 1 : opener;
      if (text[index + 1] === '[') {
        // A reference label ends at the next unescaped ']' and cannot contain an unescaped '['.
        const close = find(']', index + 2);
        const nested = find('[', index + 2);
        if (
          close !== -1 &&
          close <= paragraphEnd &&
          close - index <= 1000 &&
          (nested === -1 || nested > close)
        ) {
          const reference = text.slice(index + 2, close);
          const label = reference.trim()
            ? reference
            : index - opener <= 1000
              ? text.slice(opener + 1, index)
              : '';
          if (leakingLabels.has(referenceLabel(label))) {
            ranges.push([start, close + 1]);
            index = close;
          }
          continue;
        }
      }
      if (
        index - opener <= 1000 &&
        leakingLabels.has(referenceLabel(text.slice(opener + 1, index)))
      ) {
        ranges.push([start, index + 1]);
      }
    }
  }

  // HTML anchors, through their closing tag or to the end of the paragraph.
  const closes = closingTags(text);
  let next = 0;
  covered = 0;
  for (const match of text.matchAll(/<a\b/gi)) {
    // An anchor that starts inside an earlier one was inspected as part of it.
    if (match.index < covered) continue;
    while (next < closes.length && (closes[next] ?? 0) <= match.index) next += 1;
    covered = closes[next] ?? bounds.end(match.index);
    check(match.index, covered);
  }
  for (const match of text.matchAll(ANGLE_LINK)) check(match.index, match.index + match[0].length);

  // Replace merged leaking ranges, then check every bare token in the text between them.
  ranges.sort((a, b) => a[0] - b[0]);
  let output = '';
  let position = 0;
  const bare = (segment: string) =>
    segment.replace(URL_TOKEN, (token) => (leaks(token, permitted) ? MASK : token));
  for (const [start, end] of ranges) {
    if (end <= position) continue;
    if (start > position) output += bare(text.slice(position, start)) + MASK;
    else if (position === 0 && start === 0) output += MASK;
    position = Math.max(position, end);
  }
  return output + bare(text.slice(position));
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
