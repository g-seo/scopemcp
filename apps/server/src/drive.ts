import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import {
  isPlainObject,
  UpstreamAccessError,
  type UpstreamAccountPin,
  type UpstreamTransport,
} from '@scopemcp/core';
import type { GatewayContext } from './app.js';

export const GDRIVE = 'gdrive';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const DRIVE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A base64url-encoded JSON object or array is a token format, including objects with whitespace
 * before or after '{'. A non-JSON ID such as 'eyJanuary1' is unaffected.
 */
function isEncodedJson(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  const text = Buffer.from(value, 'base64url')
    .toString('utf8')
    .replace(/^\uFEFF/, '');
  if (!/^[\t\n\r ]*[{[]/.test(text)) return false;
  try {
    const decoded: unknown = JSON.parse(text);
    return decoded !== null && typeof decoded === 'object';
  } catch {
    return false;
  }
}

/**
 * Drive resource IDs that are never stored as a rule: the 'root' alias, which only browseScope
 * resolves, and recognized credential formats (ScopeMCP, Google and JWT tokens, long hex
 * secrets). This matches the token exclusions of writeAuditLog. Unknown base64url strings and
 * short IDs pass here, because syntax alone never proves or disproves provenance: they still
 * need live upstream verification before they are stored (D12).
 */
export function isExcludedDriveId(value: string): boolean {
  return (
    value.toLowerCase() === 'root' ||
    /^scp_/i.test(value) ||
    /^smcp_(?:at|rt|cs)_/i.test(value) ||
    /^ya29/i.test(value) ||
    /^1\/\//.test(value) ||
    value.includes('.') ||
    isEncodedJson(value) ||
    /^[a-f0-9]{32,}$/i.test(value)
  );
}

interface DriveMetadata {
  id: string;
  mimeType: string;
  trashed: boolean;
  shortcut: boolean;
}

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * Decodes one published get_file_metadata result: structuredContent when present, otherwise a
 * JSON text block. Error envelopes and malformed or conflicting identity fields give null.
 */
export function decodeDriveMetadata(result: unknown): DriveMetadata | null {
  if (!isPlainObject(result) || (result.isError !== undefined && result.isError !== false)) {
    return null;
  }
  let record: unknown = result.structuredContent;
  if (record === undefined) {
    if (!Array.isArray(result.content)) return null;
    const block = result.content.find(
      (item) => isPlainObject(item) && item.type === 'text' && typeof item.text === 'string',
    ) as { text: string } | undefined;
    if (!block) return null;
    try {
      record = JSON.parse(block.text);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(record)) return null;
  const ids = [record.id, record.fileId].filter((value) => !absent(value));
  if (!ids.length || ids.some((id) => typeof id !== 'string' || !DRIVE_ID.test(id))) return null;
  if (ids.length === 2 && ids[0] !== ids[1]) return null;
  const { mimeType, trashed, shortcutDetails } = record;
  if (typeof mimeType !== 'string' || !mimeType) return null;
  if (trashed !== undefined && typeof trashed !== 'boolean') return null;
  return {
    id: ids[0] as string,
    mimeType,
    trashed: trashed === true,
    shortcut: mimeType === SHORTCUT_MIME || !absent(shortcutDetails),
  };
}

export type DriveVerification =
  | { ok: true; pin: UpstreamAccountPin }
  | { ok: false; error: 'adapter_unavailable' | 'resource_unverified' | 'upstream_unavailable' };

/** Creates a fresh account pin and a read-only invoker bound to it. */
export function pinnedDriveInvoker(
  ctx: GatewayContext,
  userId: string,
): { pin: UpstreamAccountPin; invoker: ReturnType<UpstreamTransport['scopedInvoker']> } {
  const pin = ctx.upstream.transport.pinAccount(userId, GDRIVE);
  const invoker = ctx.upstream.transport.scopedInvoker({
    adapter: gdriveAdapter,
    userId,
    allowedActions: ['read'],
    pin,
  });
  return { pin, invoker };
}

/**
 * Verifies new Drive grants live under one account pin (D12): each ID must be returned exactly
 * (case-sensitive) by get_file_metadata, with a matching file or folder type, not trashed and
 * not a shortcut. Titles, labels, request data and existing rules are never evidence. The caller
 * must check availability (configured and active) first and re-check the pin when it commits.
 */
export async function verifyDriveGrants(
  ctx: GatewayContext,
  userId: string,
  selectors: readonly Record<string, unknown>[],
): Promise<DriveVerification> {
  let pinned: ReturnType<typeof pinnedDriveInvoker>;
  try {
    pinned = pinnedDriveInvoker(ctx, userId);
  } catch {
    return { ok: false, error: 'adapter_unavailable' };
  }
  for (const selector of selectors) {
    const { resourceId, resourceType } = selector;
    if (typeof resourceId !== 'string' || isExcludedDriveId(resourceId)) {
      return { ok: false, error: 'resource_unverified' };
    }
    let item: DriveMetadata | null;
    try {
      item = decodeDriveMetadata(
        await pinned.invoker.invoke('get_file_metadata', { fileId: resourceId }),
      );
    } catch (error) {
      if (error instanceof UpstreamAccessError && error.code === 'UPSTREAM_UNAVAILABLE') {
        return { ok: false, error: 'upstream_unavailable' };
      }
      if (error instanceof UpstreamAccessError && error.code !== 'UPSTREAM_ERROR') {
        return { ok: false, error: 'adapter_unavailable' };
      }
      return { ok: false, error: 'resource_unverified' };
    }
    if (
      !item ||
      item.id !== resourceId ||
      item.trashed ||
      item.shortcut ||
      (item.mimeType === FOLDER_MIME) !== (resourceType === 'folder')
    ) {
      return { ok: false, error: 'resource_unverified' };
    }
  }
  return { ok: true, pin: pinned.pin };
}

/**
 * Live provenance of a stored Drive rule being revoked (D12): true only when get_file_metadata
 * names exactly this ID. The resource need not still be grantable. Any failure gives false.
 */
export async function driveProvenance(
  ctx: GatewayContext,
  userId: string,
  resourceId: string,
): Promise<UpstreamAccountPin | null> {
  if (isExcludedDriveId(resourceId)) return null;
  try {
    const { pin, invoker } = pinnedDriveInvoker(ctx, userId);
    const item = decodeDriveMetadata(
      await invoker.invoke('get_file_metadata', { fileId: resourceId }),
    );
    return item?.id === resourceId ? pin : null;
  } catch {
    return null;
  }
}
