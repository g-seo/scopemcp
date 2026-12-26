import { idFromDriveUrl, isConcreteDriveId } from './drive-format.js';
import type { DriveRule, MembershipProof } from './membership.js';

export const MASK = '[masked]';

// A run of URL characters. Every run is checked for Drive references in any percent encoding.
const URL_TOKEN = /[^\s<>"'()[\]{}]+/g;
const MARKDOWN_LINK =
  /!?\[(?:\\.|[^[\]\\]|\[(?:\\.|[^\]\\])*\])*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^\r\n]*?["'])?\s*\)/g;
// One Drive host occurrence. Several can hide in one URL, joined or nested in its query.
const DRIVE_HOST = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:drive|docs|sheets|slides)\.google\.com\b/gi;
const URL_TEXT = /^[^\s<>"'()[\]{}]*/;
const LABEL = String.raw`(?:\\.|[^[\]\\]|\[(?:\\.|[^\]\\])*\])*`;
const REFERENCE_DEFINITION =
  /^[ \t]{0,3}\[((?:\\.|[^[\]\\])+)\]:[ \t]*(?:<([^>\r\n]*)>|(\S+))[^\r\n]*$/gm;
const REFERENCE_LINK = new RegExp(String.raw`!?\[(${LABEL})\][ \t]?\[((?:\\.|[^[\]\\])*)\]`, 'g');
const SHORTCUT_REFERENCE = new RegExp(String.raw`!?\[(${LABEL})\](?![(\[:])`, 'g');
const HTML_ANCHOR = /<a\b([^>]*?)>[\s\S]*?<\/a\s*>/gi;
const ANGLE_LINK = /<((?:[a-z][a-z0-9+.-]*:)?[^\s<>]+)>/gi;

const ASCII_ESCAPE = /%([0-7][0-9a-f])/gi;
const MAX_DECODE_ROUNDS = 3;

/** One decoding round. A malformed escape, such as a literal '5%', does not stop the others. */
function decodeRound(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(ASCII_ESCAPE, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

/** Decodes up to three levels. Returns null if ASCII escapes remain after the last level. */
function decoded(text: string): string | null {
  let current = text.replaceAll('&amp;', '&');
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = decodeRound(current);
    if (next === current) return current;
    current = next;
  }
  // Deeper encoding could still hide a Drive reference, so treat it as unverifiable.
  return /%[0-7][0-9a-f]/i.test(current) ? null : current;
}

/** The exact ID of one Drive URL match, or null if it cannot be parsed to a concrete ID. */
function linkedId(match: string): string | null {
  // Sentence punctuation after a bare URL is not part of the ID.
  const trimmed = match.replace(/[.,;:!?]+$/, '');
  const absolute = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = URL.parse(absolute.replace(/^http:/i, 'https:'));
  const id = url ? idFromDriveUrl(url) : null;
  return isConcreteDriveId(id) ? id : null;
}

/** True when the text holds a Drive URL whose exact ID is not permitted, or cannot be parsed. */
function leaks(text: string, permitted: ReadonlySet<string>): boolean {
  const plain = decoded(text);
  if (plain === null) return true;
  const starts = [...plain.matchAll(DRIVE_HOST)].map(({ index }) => index);
  // Check each host occurrence up to the next one, so an approved URL cannot carry another.
  return starts.some((start, position) => {
    const segment = plain.slice(start, starts[position + 1] ?? plain.length);
    const id = linkedId(URL_TEXT.exec(segment)?.[0] ?? '');
    return id === null || !permitted.has(id);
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
  for (const [, label = '', angled, url] of text.matchAll(REFERENCE_DEFINITION)) {
    if (leaks(angled ?? url ?? '', permitted)) leakingLabels.add(referenceLabel(label));
  }
  // Mask links that can span lines before definitions, whose line replacement could otherwise
  // remove their closing syntax. A link is masked whole when its label or target leaks.
  return text
    .replace(MARKDOWN_LINK, (link) => (leaks(link, permitted) ? MASK : link))
    .replace(HTML_ANCHOR, (link) => (leaks(link, permitted) ? MASK : link))
    .replace(REFERENCE_LINK, (link, label: string, reference: string) =>
      leakingLabels.has(referenceLabel(reference || label)) ? MASK : link,
    )
    .replace(SHORTCUT_REFERENCE, (link, label: string) =>
      leakingLabels.has(referenceLabel(label)) ? MASK : link,
    )
    .replace(REFERENCE_DEFINITION, (definition, _label, angled?: string, url?: string) =>
      leaks(angled ?? url ?? '', permitted) ? MASK : definition,
    )
    .replace(ANGLE_LINK, (link, url: string) => (leaks(url, permitted) ? MASK : link))
    .replace(URL_TOKEN, (token) => (leaks(token, permitted) ? MASK : token));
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
