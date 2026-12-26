import { idFromDriveUrl, isConcreteDriveId } from './drive-format.js';
import type { DriveRule, MembershipProof } from './membership.js';

export const MASK = '[masked]';

// Absolute or scheme-less Drive, Docs, Sheets and Slides URLs, including percent-encoded ones.
const DRIVE_URL =
  /(?:https?:(?:\/\/|%2F%2F))?(?:[a-z0-9-]+\.)*(?:drive|docs|sheets|slides)\.google\.com\b(?::\d+)?(?:(?:[/?#]|%2F|%3F|%23)[^\s<>"'()[\]{}]*)?/gi;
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

function decoded(text: string): string {
  let current = text.replaceAll('&amp;', '&');
  for (let round = 0; round < 3; round += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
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

function hrefOf(attributes: string): string {
  return (
    /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attributes)?.slice(1).join('') ?? ''
  );
}

/**
 * Masks every Drive, Docs, Sheets and Slides reference whose exact ID is outside `permitted`.
 * Links are masked with their labels. Unrelated links and permitted references are kept.
 */
export function maskDriveText(text: string, permitted: ReadonlySet<string>): string {
  // Reference-style links keep their label away from the URL, so mask both by label.
  const leakingLabels = new Set<string>();
  const withoutDefinitions = text.replace(
    REFERENCE_DEFINITION,
    (definition, label: string, angled: string | undefined, url: string | undefined) => {
      if (!leaks(angled ?? url ?? '', permitted)) return definition;
      leakingLabels.add(referenceLabel(label));
      return MASK;
    },
  );
  return withoutDefinitions
    .replace(REFERENCE_LINK, (link, label: string, reference: string) =>
      leakingLabels.has(referenceLabel(reference || label)) ? MASK : link,
    )
    .replace(SHORTCUT_REFERENCE, (link, label: string) =>
      leakingLabels.has(referenceLabel(label)) ? MASK : link,
    )
    .replace(MARKDOWN_LINK, (link, angled: string | undefined, url: string | undefined) =>
      leaks(angled ?? url ?? '', permitted) ? MASK : link,
    )
    .replace(HTML_ANCHOR, (link, attributes: string) =>
      leaks(hrefOf(attributes), permitted) || leaks(link, permitted) ? MASK : link,
    )
    .replace(ANGLE_LINK, (link, url: string) => (leaks(url, permitted) ? MASK : link))
    .replace(DRIVE_URL, (url) => (leaks(url, permitted) ? MASK : url));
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
