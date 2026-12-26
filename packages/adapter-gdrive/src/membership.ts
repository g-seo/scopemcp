import type { ScopedUpstreamInvoker, ScopeRule } from '@scopemcp/adapter-sdk';
import { type DriveItem, isConcreteDriveId, parseMetadata } from './drive-format.js';

/** Most parent steps from a resource to its approved boundary. */
export const MAX_DEPTH = 10;
/** Most get_file_metadata calls for one candidate, shared by a shortcut and its target. */
export const MAX_HOPS = 20;

export interface DriveRule {
  id: string;
  resourceId: string;
  resourceType: 'file' | 'folder';
  includeDescendants: boolean;
}

const SELECTOR_KEYS = 'includeDescendants,resourceId,resourceType';

export function validRules(rules: ScopeRule[]): DriveRule[] {
  return rules.flatMap((rule) => {
    const { resourceId, resourceType, includeDescendants } = rule.selector;
    if (
      rule.adapterId !== 'gdrive' ||
      rule.selectorType !== 'hierarchy' ||
      !rule.actions.includes('read') ||
      Object.keys(rule.selector).sort().join(',') !== SELECTOR_KEYS ||
      !isConcreteDriveId(resourceId) ||
      (resourceType !== 'file' && resourceType !== 'folder') ||
      typeof includeDescendants !== 'boolean'
    )
      return [];
    return [{ id: rule.id, resourceId, resourceType, includeDescendants }];
  });
}

export interface Budget {
  hops: number;
}

/** Everything one candidate verification needs. Nothing is cached across invocations. */
export interface VerifyContext {
  upstream: ScopedUpstreamInvoker;
  rules: DriveRule[];
  budget: Budget;
}

export type Denial = { deny: string };

export interface MembershipProof {
  rule: DriveRule;
  item: DriveItem;
  /** Verified folders from the approved boundary down to the direct parent. Empty if direct. */
  chain: DriveItem[];
  /** The resource and every folder on its verified chain. */
  provenIds: Set<string>;
  reasonCode: 'ALLOW_DIRECT' | 'ALLOW_ANCESTOR' | 'ALLOW_SHARED_DRIVE';
}

/** Fetches and validates live metadata for one exact ID, counting it against the budget. */
export async function loadItem(ctx: VerifyContext, id: string): Promise<DriveItem | Denial> {
  if (ctx.budget.hops >= MAX_HOPS) return { deny: 'HOPS_EXCEEDED' };
  ctx.budget.hops += 1;
  let item: DriveItem;
  try {
    item = parseMetadata(await ctx.upstream.invoke('get_file_metadata', { fileId: id }));
  } catch {
    return { deny: 'UPSTREAM_ERROR' };
  }
  return item.id === id ? item : { deny: 'ID_MISMATCH' };
}

function kindOf(item: DriveItem): DriveRule['resourceType'] | null {
  return item.kind === 'shortcut' ? null : item.kind;
}

/**
 * Proves that a live item lies inside an approved boundary. It walks one live parent at a time
 * and stops at the nearest folder rule with includeDescendants: true. Shared drive membership is
 * used only when the parent is genuinely missing, and only for an approved shared drive root.
 */
export async function verifyMembership(
  ctx: VerifyContext,
  item: DriveItem,
): Promise<MembershipProof | Denial> {
  const { rules } = ctx;
  if (item.trashed) return { deny: 'TRASHED' };
  const proof = (
    rule: DriveRule,
    reasonCode: MembershipProof['reasonCode'],
    chain: DriveItem[] = [],
  ): MembershipProof => ({
    rule,
    item,
    chain,
    provenIds: new Set([item.id, ...chain.map(({ id }) => id)]),
    reasonCode,
  });

  // A shared drive root is a parentless folder. Any other node claiming to be one is contradictory.
  const isContradictoryRoot = (node: DriveItem) =>
    node.sharedDriveId === node.id && (node.kind !== 'folder' || node.parentId !== null);
  if (isContradictoryRoot(item)) return { deny: 'SHARED_DRIVE_CONFLICT' };
  if (item.parentId === item.id) return { deny: 'CYCLE' };

  const direct = rules.find(
    (rule) => rule.resourceId === item.id && rule.resourceType === kindOf(item),
  );
  if (direct) return proof(direct, 'ALLOW_DIRECT');

  const boundary = (id: string) =>
    rules.find(
      (rule) => rule.resourceId === id && rule.resourceType === 'folder' && rule.includeDescendants,
    );
  const sharedDrive = item.sharedDriveId;
  const visited = new Set([item.id]);
  const parents: DriveItem[] = [];
  let current = item;

  for (;;) {
    let parentId = current.parentId;
    let viaSharedDrive = false;
    if (parentId === null) {
      // Items at a shared drive root may omit the parent. Only an approved root can grant them.
      if (!sharedDrive || current.id === sharedDrive || !boundary(sharedDrive)) {
        return { deny: 'NO_ANCESTOR_MATCH' };
      }
      parentId = sharedDrive;
      viaSharedDrive = true;
    }
    if (visited.has(parentId)) return { deny: 'CYCLE' };
    if (parents.length >= MAX_DEPTH) return { deny: 'DEPTH_EXCEEDED' };
    visited.add(parentId);

    const parent = await loadItem(ctx, parentId);
    if ('deny' in parent) {
      return parent.deny === 'HOPS_EXCEEDED' ? parent : { deny: `ANCESTOR_${parent.deny}` };
    }
    if (parent.kind !== 'folder') return { deny: 'ANCESTOR_NOT_FOLDER' };
    if (parent.trashed) return { deny: 'ANCESTOR_TRASHED' };
    const parentDrive = parent.sharedDriveId;
    const consistent = sharedDrive
      ? parentDrive === sharedDrive || (parentDrive === null && parent.id === sharedDrive)
      : parentDrive === null;
    if (!consistent || isContradictoryRoot(parent)) return { deny: 'SHARED_DRIVE_CONFLICT' };
    // The node named as the shared drive is its root, however it was reached, so it has no parent.
    if (parent.id === sharedDrive && parent.parentId !== null) {
      return { deny: 'SHARED_DRIVE_CONFLICT' };
    }
    // The fetched metadata already proves a cycle, so deny before trusting this node as a boundary.
    if (parent.parentId !== null && visited.has(parent.parentId)) return { deny: 'CYCLE' };

    parents.push(parent);
    const rule = boundary(parent.id);
    if (rule) {
      return proof(
        rule,
        viaSharedDrive ? 'ALLOW_SHARED_DRIVE' : 'ALLOW_ANCESTOR',
        [...parents].reverse(),
      );
    }
    // A shared drive root has no parent, so there is nowhere above it to look.
    if (parent.id === sharedDrive) return { deny: 'NO_ANCESTOR_MATCH' };
    current = parent;
  }
}

/** Only a folder can be a shared drive root, so a file or shortcut naming itself is contradictory. */
function claimsOwnSharedDrive(item: DriveItem): boolean {
  return item.kind !== 'folder' && item.sharedDriveId === item.id;
}

export interface AccessibleFile {
  /** Proof of the regular file whose content is returned (the target for a shortcut). */
  proof: MembershipProof;
  /** Proof of the shortcut's own location, when the requested item was a shortcut. */
  shortcut?: MembershipProof;
}

/**
 * Resolves a live item to a readable regular file. A shortcut must be in scope itself, and its
 * target must be independently proven against the same rules with fresh metadata.
 */
export async function resolveAccessibleFile(
  ctx: VerifyContext,
  item: DriveItem,
): Promise<AccessibleFile | Denial> {
  if (item.trashed) return { deny: 'TRASHED' };
  if (item.kind === 'folder') return { deny: 'FOLDER_NOT_READABLE' };
  if (claimsOwnSharedDrive(item)) return { deny: 'SHARED_DRIVE_CONFLICT' };
  if (item.kind === 'file') {
    const proof = await verifyMembership(ctx, item);
    return 'deny' in proof ? proof : { proof };
  }

  const shortcut = await verifyMembership(ctx, item);
  if ('deny' in shortcut) return { deny: `SHORTCUT_${shortcut.deny}` };
  const targetId = item.targetId;
  if (targetId === null) return { deny: 'SHORTCUT_TARGET_MISSING' };
  if (targetId === item.id) return { deny: 'SHORTCUT_CYCLE' };

  const target = await loadItem(ctx, targetId);
  if ('deny' in target) return { deny: `SHORTCUT_TARGET_${target.deny}` };
  if (target.trashed) return { deny: 'SHORTCUT_TARGET_TRASHED' };
  if (target.kind === 'shortcut') return { deny: 'SHORTCUT_CHAIN' };
  if (target.kind === 'folder') return { deny: 'SHORTCUT_TARGET_FOLDER' };
  if (claimsOwnSharedDrive(target)) return { deny: 'SHARED_DRIVE_CONFLICT' };
  const proof = await verifyMembership(ctx, target);
  if ('deny' in proof) return { deny: `SHORTCUT_TARGET_${proof.deny}` };
  return { proof, shortcut };
}
