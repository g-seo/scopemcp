import type { ExecuteToolParams, JsonObject, ScopeRule } from '@scopemcp/adapter-sdk';
import { notionAdapter } from '../../src/index.js';
import { notionUrl, refToId } from '../../src/notion-format.js';

export const fixtureId = (n: number) =>
  `01234567-89ab-cdef-0123-${n.toString(16).padStart(12, '0')}`;

interface Node {
  id: string;
  type: 'page' | 'database' | 'folder';
  title: string;
  parent?: string;
  linked?: boolean;
  ancestorPath?: boolean;
  body?: string;
  highlight?: string;
  properties?: JsonObject;
  schemaJson?: JsonObject;
  dataSourceId?: string;
  rows?: JsonObject[];
}

export function scopeRule(
  resourceId: string,
  includeDescendants = true,
  resourceType = 'page',
): ScopeRule {
  return {
    id: resourceId,
    adapterId: 'notion',
    selectorType: 'hierarchy',
    actions: ['read'],
    selector: { resourceId, resourceType, includeDescendants },
    sessionId: fixtureId(0),
    displayLabel: resourceId,
  };
}

export function createNotionWorkspace(input: Node[]) {
  const nodes = new Map(input.map((node) => [node.id, { ...node }]));
  const revoked = new Set<string>();
  const calls: { name: string; args: JsonObject }[] = [];
  const searchLeaks: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  function ancestors(node: Node): Node[] {
    const result: Node[] = [];
    const seen = new Set([node.id]);
    let id = node.parent;
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent = nodes.get(id);
      if (!parent) break;
      result.push(parent);
      id = parent.parent;
    }
    return result;
  }

  const result = (value: unknown, isError = false) => ({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    isError,
  });
  const denied = () =>
    result(
      {
        name: 'validation_error',
        integration_id: 'int-LEAK',
        request_id: 'req-LEAK',
        spaceId: 'space-LEAK',
      },
      true,
    );
  const preview = { rows: [{ title: 'preview row secret' }] };

  function toolResult(name: string, args: JsonObject) {
    calls.push({ name, args });
    if (name === 'notion-fetch') {
      const id = refToId(args.id);
      const node = id ? nodes.get(id) : undefined;
      if (!node || revoked.has(node.id)) return denied();
      const { type, title, schemaJson, dataSourceId } = node;
      const url = notionUrl(node.id);
      const path = (node.ancestorPath ? ancestors(node) : [])
        .map(
          (parent) =>
            `<parent-${parent.type} url="${notionUrl(parent.id)}" title="${parent.title}"/>`,
        )
        .join('\n');
      const schema = JSON.stringify(schemaJson ?? {});
      const metadata = dataSourceId
        ? `<data-source url='collection://${dataSourceId}'><data-source-state>${schema}</data-source-state></data-source>`
        : schemaJson
          ? `<parent-data-source-schema>\n${schema}\n</parent-data-source-schema>`
          : '';
      const children = [...nodes.values()]
        .filter(
          (child) =>
            child.parent === node.id &&
            child.type !== 'folder' &&
            child.linked !== false &&
            !revoked.has(child.id),
        )
        .map(
          (child) =>
            `<${child.type} url="{{${notionUrl(child.id)}}}">${child.title}</${child.type}>`,
        );
      return result({
        url,
        title,
        metadata: { type },
        database_preview: preview,
        text: `<${type} url="${url}" title="${title}">
<ancestor-path>${path}</ancestor-path>
${metadata}
<properties>${JSON.stringify(node.properties ?? {})}</properties>
<content>
${children.join('\n')}
${node.body ?? ''}
</content>
</${type}>`,
      });
    }

    if (name === 'notion-search') {
      const root = refToId(args.page_url);
      if (!root || !nodes.has(root) || revoked.has(root)) return denied();
      const query = String(args.query).toLowerCase();
      return result({
        results: [...nodes.values()]
          .filter(
            (node) =>
              !revoked.has(node.id) &&
              (searchLeaks.includes(node.id) ||
                node.id === root ||
                ancestors(node).some(({ id }) => id === root)) &&
              `${node.title} ${node.highlight ?? node.body ?? ''}`.toLowerCase().includes(query),
          )
          .map((node) => ({
            id: node.id,
            url: notionUrl(node.id),
            type: node.type,
            title: node.title,
            highlight: node.highlight ?? node.body ?? '',
            path: [
              'Workspace',
              ...ancestors(node)
                .reverse()
                .map(({ title }) => title),
              node.title,
            ].join(' / '),
            database_preview: preview,
          })),
      });
    }

    if (
      name === 'notion-query-data-sources' &&
      args.mode === 'rows' &&
      Array.isArray(args.data_source_urls)
    ) {
      const sources = args.data_source_urls.map(refToId);
      const databases = [...nodes.values()].filter(
        (node) => node.dataSourceId && sources.includes(node.dataSourceId) && !revoked.has(node.id),
      );
      if (databases.length)
        return result({
          results: databases.flatMap((node) => node.rows ?? []),
          database_preview: preview,
        });
    }
    return denied();
  }

  return {
    toolResult,
    calls,
    searchLeaks,
    get maxInFlight() {
      return maxInFlight;
    },
    invoker({ delayMs = 0 } = {}) {
      return {
        async invoke(name: string, args: JsonObject) {
          inFlight += 1;
          maxInFlight = Math.max(inFlight, maxInFlight);
          try {
            if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
            const value = toolResult(name, args);
            if (value.isError) throw new Error('UPSTREAM_ERROR');
            return value;
          } finally {
            inFlight -= 1;
          }
        },
      };
    },
    move(id: string, parent: string) {
      const node = nodes.get(id);
      if (node) node.parent = parent;
    },
    remove(id: string) {
      nodes.delete(id);
    },
    revoke(id: string) {
      revoked.add(id);
    },
  };
}

export function execute(
  upstream: ExecuteToolParams['upstream'],
  rules: ScopeRule[],
  toolName: string,
  args: JsonObject,
  sessionCaps: ExecuteToolParams['sessionCaps'] = { has: async () => false, grant: async () => {} },
) {
  return notionAdapter.executeTool({
    upstream,
    rules,
    toolName,
    args,
    allowedActions: ['read'],
    sessionCaps,
  });
}
