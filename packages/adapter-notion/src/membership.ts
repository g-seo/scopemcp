import type { ScopedUpstreamInvoker, ScopeRule } from '@scopemcp/adapter-sdk';
import {
  ancestorEntries,
  ancestorPath,
  contentChildren,
  dataSourceIds,
  EXACT_ID,
  type NotionDoc,
  normalizeId,
  parseFetchResult,
} from './notion-format.js';

export const MAX_DEPTH = 10;
export const MAX_HOPS = 20;

export interface NotionRule {
  id: string;
  resourceId: string;
  resourceType: NotionDoc['type'];
  includeDescendants: boolean;
}

export function validRules(rules: ScopeRule[]): NotionRule[] {
  return rules.flatMap((rule) => {
    const { resourceId, resourceType, includeDescendants } = rule.selector;
    if (
      rule.adapterId !== 'notion' ||
      rule.selectorType !== 'hierarchy' ||
      !rule.actions.includes('read') ||
      typeof resourceId !== 'string' ||
      !EXACT_ID.test(resourceId) ||
      (resourceType !== 'page' && resourceType !== 'database' && resourceType !== 'folder') ||
      typeof includeDescendants !== 'boolean'
    )
      return [];
    return [{ id: rule.id, resourceId: normalizeId(resourceId), resourceType, includeDescendants }];
  });
}

interface ChainEntry {
  id: string;
  title: string;
}

export interface MembershipProof {
  rule: NotionRule;
  doc: NotionDoc;
  chain: ChainEntry[];
  keepAncestorIds: Set<string>;
  childrenAllowed: boolean;
  allowedIds: Set<string>;
  reasonCode: 'ALLOW_DIRECT' | 'ALLOW_ANCESTOR' | 'ALLOW_TOPDOWN';
}

export async function verifyMembership(
  upstream: ScopedUpstreamInvoker,
  rules: NotionRule[],
  targetId: string,
  { pathHint }: { pathHint?: string } = {},
): Promise<MembershipProof | { deny: string }> {
  const fetchDoc = async (id: string) =>
    parseFetchResult(await upstream.invoke('notion-fetch', { id }));
  let doc: NotionDoc | null;
  try {
    doc = await fetchDoc(targetId);
  } catch {
    return { deny: 'UPSTREAM_ERROR' };
  }
  if (!doc) return { deny: 'NOT_FOUND' };
  if (doc.id !== targetId) return { deny: 'ID_MISMATCH' };

  const prove = (
    rule: NotionRule,
    reasonCode: MembershipProof['reasonCode'],
    chain: ChainEntry[] = [],
    keepAncestorIds = new Set<string>(),
  ): MembershipProof => ({
    rule,
    doc,
    chain,
    keepAncestorIds,
    childrenAllowed: rule.includeDescendants,
    allowedIds: new Set([
      targetId,
      ...chain.map(({ id }) => id),
      ...rules.map(({ resourceId }) => resourceId),
      ...(doc.type === 'database' ? dataSourceIds(doc.body) : []),
    ]),
    reasonCode,
  });

  const direct = rules.find((rule) => rule.resourceId === targetId);
  if (direct) return prove(direct, 'ALLOW_DIRECT');
  if (doc.type === 'folder') return { deny: 'FOLDER_NOT_ROOT' };

  const roots = rules.filter((rule) => rule.includeDescendants);
  const entries = ancestorEntries(doc.body);
  for (const [index, entry] of entries.entries()) {
    const rule = roots.find(({ resourceId }) => resourceId === entry.id);
    if (rule) {
      const chain = entries.slice(0, index + 1).reverse();
      return prove(rule, 'ALLOW_ANCESTOR', chain, new Set(chain.map(({ id }) => id)));
    }
  }
  if (ancestorPath(doc.body).trim()) {
    return { deny: 'NO_ANCESTOR_MATCH' };
  }

  const hints = new Set(pathHint?.split('/').map((part) => part.trim()));
  const visited = new Set<string>([targetId]);
  let hops = 0;
  for (const rule of roots) {
    const queue: { id: string; parents: ChainEntry[] }[] = [{ id: rule.resourceId, parents: [] }];
    for (const { id, parents } of queue) {
      if (visited.has(id)) continue;
      if (hops >= MAX_HOPS) return { deny: 'UNPROVABLE' };
      visited.add(id);
      hops += 1;
      const node = await fetchDoc(id).catch(() => null);
      if (!node || node.id !== id || (node.type === 'folder' && id !== rule.resourceId)) continue;
      const chain = [...parents, { id, title: node.title }];
      const children = contentChildren(node.body);
      if (children.some((child) => child.id === targetId))
        return prove(rule, 'ALLOW_TOPDOWN', chain);
      if (chain.length >= MAX_DEPTH) continue;
      children.sort((a, b) => Number(hints.has(b.text)) - Number(hints.has(a.text)));
      for (const child of children) queue.push({ id: child.id, parents: chain });
    }
  }
  return { deny: 'UNPROVABLE' };
}
