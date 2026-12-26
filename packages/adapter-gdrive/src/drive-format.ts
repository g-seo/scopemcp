import type { JsonObject } from '@scopemcp/adapter-sdk';

export const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Drive's alias for the My Drive root folder. It is never a valid rule or tool target. */
export const ROOT_ALIAS = 'root';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com']);
const DOC_KINDS = new Set(['document', 'spreadsheets', 'presentation']);
const ACCOUNT_INDEX = /^\d{1,2}$/;

/** Thrown for any upstream result that does not match the expected shape. */
export class DriveFormatError extends Error {
  constructor() {
    super('GDRIVE_MALFORMED');
    this.name = 'DriveFormatError';
  }
}

function malformed(): never {
  throw new DriveFormatError();
}

export function isDriveId(value: unknown): value is string {
  return typeof value === 'string' && DRIVE_ID_PATTERN.test(value);
}

/** A real Drive ID, as opposed to the 'root' alias. Comparison is case-sensitive. */
export function isConcreteDriveId(value: unknown): value is string {
  return isDriveId(value) && value !== ROOT_ALIAS;
}

export function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function skipAccountIndex(segments: string[]): string[] {
  return segments[0] === 'u' && ACCOUNT_INDEX.test(segments[1] ?? '')
    ? segments.slice(2)
    : segments;
}

/** Extracts the file or folder ID of a recognized Drive, Docs, Sheets or Slides URL. */
export function idFromDriveUrl(url: URL): string | null {
  if (url.username || url.password || url.port || !DRIVE_HOSTS.has(url.hostname)) return null;
  const queryIds = url.searchParams.getAll('id');
  if (queryIds.length > 1) return null;
  const queryId = queryIds[0];
  let segments = url.pathname.split('/').filter(Boolean);
  let pathId: string | undefined;

  if (segments.length === 1 && segments[0] === 'open') {
    pathId = undefined;
  } else if (url.hostname === 'drive.google.com') {
    if (segments[0] === 'drive') {
      segments = skipAccountIndex(segments.slice(1));
      if (segments[0] === 'folders' && segments.length === 2) pathId = segments[1];
      else if (segments[0] === 'my-drive' && segments.length === 1) pathId = ROOT_ALIAS;
      else return null;
    } else {
      segments = skipAccountIndex(segments);
      if (segments[0] === 'file' && segments[1] === 'd' && segments.length >= 3)
        pathId = segments[2];
      else return null;
    }
  } else if (DOC_KINDS.has(segments[0] ?? '')) {
    segments = skipAccountIndex(segments.slice(1));
    // '/d/e/<id>' is a published-to-web copy, not the file ID.
    if (segments[0] === 'd' && segments.length >= 2 && segments[1] !== 'e') pathId = segments[1];
    else return null;
  } else {
    return null;
  }

  if (pathId === undefined) return isDriveId(queryId) ? queryId : null;
  if (queryId !== undefined && queryId !== pathId) return null;
  return isDriveId(pathId) ? pathId : null;
}

/**
 * Parses a raw Drive ID or a recognized HTTPS Drive URL. Case is preserved. My Drive URLs and the
 * raw 'root' alias return 'root', which only browseScope may resolve.
 */
export function parseDriveId(input: string): string | null {
  const trimmed = input.trim();
  if (isDriveId(trimmed)) return trimmed;
  const url = URL.parse(trimmed);
  if (url?.protocol !== 'https:') return null;
  return idFromDriveUrl(url);
}

export function driveUrl(id: string, kind: DriveItem['kind']): string {
  return kind === 'folder'
    ? `https://drive.google.com/drive/folders/${id}`
    : `https://drive.google.com/file/d/${id}/view`;
}

/** Returns the JSON object of an MCP tool result, preferring structuredContent. */
export function parseDriveResult(value: unknown): JsonObject {
  const result = object(value) ?? malformed();
  if (result.isError !== undefined && result.isError !== false) malformed();
  if (result.structuredContent !== undefined)
    return object(result.structuredContent) ?? malformed();
  if (!Array.isArray(result.content)) malformed();
  const block = result.content
    .map(object)
    .find((item) => item?.type === 'text' && typeof item.text === 'string');
  if (!block) malformed();
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.text as string);
  } catch {
    malformed();
  }
  return object(parsed) ?? malformed();
}

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Reads a pair of alias ID fields. Both must be valid and agree when present. */
function aliasId(primary: unknown, alias: unknown): string | null {
  const values = [primary, alias].filter((value) => !absent(value));
  for (const value of values) if (!isConcreteDriveId(value)) malformed();
  if (values.length === 2 && values[0] !== values[1]) malformed();
  return (values[0] as string | undefined) ?? null;
}

export interface DriveItem {
  id: string;
  /** For display only. Never use it to decide access. */
  title: string;
  mimeType: string;
  kind: 'file' | 'folder' | 'shortcut';
  parentId: string | null;
  sharedDriveId: string | null;
  trashed: boolean;
  /** The shortcut target, or null for a shortcut without one. Always null for other kinds. */
  targetId: string | null;
}

/** Normalizes a published Drive MCP File object and its defensive field aliases. */
export function normalizeFile(record: JsonObject): DriveItem {
  const id = aliasId(record.id, record.fileId) ?? malformed();

  let parentsEntry: unknown;
  if (!absent(record.parents)) {
    if (!Array.isArray(record.parents) || record.parents.length > 1) malformed();
    parentsEntry = record.parents[0];
  }
  const parentId = aliasId(record.parentId, parentsEntry);
  const sharedDriveId = aliasId(record.sharedDriveId, record.driveId);

  const { mimeType } = record;
  if (typeof mimeType !== 'string' || !mimeType) malformed();
  const kind =
    mimeType === FOLDER_MIME ? 'folder' : mimeType === SHORTCUT_MIME ? 'shortcut' : 'file';

  if (record.trashed !== undefined && typeof record.trashed !== 'boolean') malformed();
  const title = typeof record.title === 'string' ? record.title : record.name;
  if (title !== undefined && title !== null && typeof title !== 'string') malformed();

  let targetId: string | null = null;
  if (!absent(record.shortcutDetails)) {
    const details = object(record.shortcutDetails) ?? malformed();
    targetId = aliasId(details.targetId, details.targetFileId);
    if (kind !== 'shortcut' && targetId !== null) malformed();
  }

  return {
    id,
    title: (title ?? '').trim(),
    mimeType,
    kind,
    parentId,
    sharedDriveId,
    trashed: record.trashed === true,
    targetId,
  };
}

/** The ID of a search hit, or null when it is missing, malformed, conflicting or trashed. */
export function hitId(entry: unknown): string | null {
  const record = object(entry);
  if (!record || record.trashed === true) return null;
  try {
    return aliasId(record.id, record.fileId);
  } catch {
    return null;
  }
}

export function parseMetadata(value: unknown): DriveItem {
  return normalizeFile(parseDriveResult(value));
}

export function parseSearchResult(value: unknown): { files: unknown[]; nextPageToken?: string } {
  const result = parseDriveResult(value);
  const files = result.files ?? [];
  if (!Array.isArray(files)) malformed();
  const token = result.nextPageToken;
  if (!absent(token) && typeof token !== 'string') malformed();
  return absent(token) ? { files } : { files, nextPageToken: token as string };
}

export interface DriveContent {
  text: string;
  textFormattingNotSupported: boolean;
}

/**
 * Reads the body of a published read_file_content result ({ fileContent, commentThreads,
 * textFormattingNotSupported }). The fileId is optional, but must match when returned. Comments
 * and every other field are ignored.
 */
export function parseReadContent(value: unknown, fileId: string): DriveContent {
  const result = parseDriveResult(value);
  const returnedId = aliasId(result.id, result.fileId);
  if (returnedId !== null && returnedId !== fileId) malformed();

  const body = [result.fileContent, result.textContent, result.content].find(
    (field) => field !== undefined && field !== null,
  );
  if (typeof body !== 'string') malformed();
  const formatting = result.textFormattingNotSupported;
  if (formatting !== undefined && typeof formatting !== 'boolean') malformed();
  return { text: body, textFormattingNotSupported: formatting === true };
}
