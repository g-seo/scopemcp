import { idFromDriveUrl, isConcreteDriveId } from './drive-format.js';
import type { DriveRule, MembershipProof } from './membership.js';

export const MASK = '[masked]';

// Absolute or scheme-less Drive, Docs, Sheets and Slides URLs, including percent-encoded ones.
const DRIVE_URL =
  /(?:https?:(?:\/\/|%2F%2F))?(?:[a-z0-9-]+\.)*(?:drive|docs|sheets|slides)\.google\.com\b(?::\d+)?(?:(?:[/?#]|%2F|%3F|%23)[^\s<>"'()[\]{}]*)?/gi;
const MARKDOWN_LINK =
  /!?\[(?:\\.|[^[\]\\]|\[(?:\\.|[^\]\\])*\])*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^\r\n]*?["'])?\s*\)/g;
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
  return [...decoded(text).matchAll(DRIVE_URL)].some(([match]) => {
    const id = linkedId(match);
    return id === null || !permitted.has(id);
  });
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
  return text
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
