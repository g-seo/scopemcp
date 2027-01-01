import type { ExecuteToolParams, JsonObject, ScopeRule } from '@scopemcp/adapter-sdk';
import { notionAdapter } from '../../src/index.js';
import { object, refToId } from '../../src/notion-format.js';

export const fixtureId = (n: number) =>
  `01234567-89ab-cdef-0123-${n.toString(16).padStart(12, '0')}`;

export const appUrl = (id: string) => `https://app.notion.com/p/${id.replaceAll('-', '')}`;
export const viewSourceId = fixtureId(0xfff);

export function fetchPreamble(type: 'Page' | 'Database' | 'Folder', id: string): string {
  return `Here is the result of "fetch" for the ${type} with URL ${appUrl(id)} as of 2026-12-25T00:00:00.000Z:\n`;
}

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
  dataSources?: { id: string; rows?: JsonObject[]; hasMore?: boolean }[];
  icon?: string;
  discussions?: string;
  preamble?: boolean;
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

export function createNotionWorkspace(input: Node[], { raw = false } = {}) {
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
      const { type, title, schemaJson } = node;
      const url = appUrl(node.id);
      const path = (node.ancestorPath ? ancestors(node) : [])
        .map(
          (parent) => `<parent-${parent.type} url="${appUrl(parent.id)}" title="${parent.title}"/>`,
        )
        .join('\n');
      const schema = JSON.stringify(schemaJson ?? {});
      const pathSection = `<ancestor-path>${path}</ancestor-path>`;
      const properties = `<properties>${JSON.stringify(node.properties ?? {})}</properties>`;
      const parentSchema = schemaJson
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
          (child) => `<${child.type} url="{{${appUrl(child.id)}}}">${child.title}</${child.type}>`,
        );
      const label = type === 'database' ? 'Database' : type === 'folder' ? 'Folder' : 'Page';
      const preamble = (node.preamble ?? type !== 'database') ? fetchPreamble(label, node.id) : '';
      const sources = (node.dataSources ?? []).map(
        ({ id }) => `
<data-source url="collection://${id}" database-url="${url}">
The title of this Data Source is: ${title}
<data-source-state>${JSON.stringify({ schema: schemaJson ?? {} })}</data-source-state>
<sqlite-table>CREATE TABLE "collection://${id}" (
  url TEXT UNIQUE,
  "Name" TEXT -- title column; a < b
)</sqlite-table>
</data-source>`,
      );
      const body =
        type === 'database'
          ? `<database url="${url}" inline="true">
The title of this Database is: ${title}
${pathSection}
${node.properties ? properties : ''}
Here are the Database's Data Sources:
Each data source has its own schema.
<data-sources>${sources.join('\n')}</data-sources>
Here are the Database's Views:
<views><view url="view://${fixtureId(0xa00)}">{"name":"Default","dataSourceUrl":"collection://${viewSourceId}","filter":"a < b"}</view></views>
</database>`
          : `<${type} url="${url}?pvs=204" title="${title}">
${pathSection}
${parentSchema}
${properties}
<iconMetadata>${node.icon ?? 'null'}</iconMetadata>
${node.discussions === undefined ? '' : `<page-discussions>${node.discussions}</page-discussions>`}
<content>
${children.join('\n')}
${node.body ?? ''}
</content>
</${type}>`;
      const text = preamble + body;
      return raw
        ? { content: [{ type: 'text', text }], isError: false }
        : result({ url, title, metadata: { type }, database_preview: preview, text });
    }

    if (name === 'notion-search') {
      const root = refToId(args.page_url);
      if (args.page_url !== undefined && (!root || !nodes.has(root) || revoked.has(root)))
        return denied();
      const query = String(args.query).toLowerCase();
      return result({
        results: [...nodes.values()]
          .filter(
            (node) =>
              !revoked.has(node.id) &&
              (!root ||
                searchLeaks.includes(node.id) ||
                node.id === root ||
                ancestors(node).some(({ id }) => id === root)) &&
              `${node.title} ${node.highlight ?? node.body ?? ''}`.toLowerCase().includes(query),
          )
          .map((node) => ({
            id: node.id,
            url: appUrl(node.id),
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

    if (name === 'notion-query-data-sources') {
      const data = object(args.data);
      if (
        Object.keys(args).length !== 1 ||
        !data ||
        Object.keys(data).sort().join(',') !== 'data_source_url,limit,mode' ||
        data.mode !== 'rows' ||
        data.limit !== 100 ||
        typeof data.data_source_url !== 'string' ||
        !/^collection:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          data.data_source_url,
        )
      ) {
        return denied();
      }
      const id = refToId(data.data_source_url);
      const source = [...nodes.values()]
        .filter((node) => node.type === 'database' && !revoked.has(node.id))
        .flatMap((node) => node.dataSources ?? [])
        .find((source) => source.id === id);
      if (source) {
        return result({
          results: source.rows ?? [],
          has_more: source.hasMore ?? false,
          database_preview: preview,
        });
      }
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
