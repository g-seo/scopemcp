import type { AdapterManifest } from '@scopemcp/adapter-sdk';

export const manifest: AdapterManifest = {
  id: 'notion',
  displayName: 'Notion',
  upstreamEndpoint: 'https://mcp.notion.com/mcp',
  authSpec: { kind: 'oauth21_dcr', scopes: [] },
  selectorSchema: {
    type: 'object',
    properties: {
      resourceId: { type: 'string', format: 'uuid' },
      resourceType: { enum: ['page', 'database', 'folder'] },
      includeDescendants: { type: 'boolean' },
    },
    required: ['resourceId', 'resourceType', 'includeDescendants'],
    additionalProperties: false,
  },
  exposedTools: [
    {
      name: 'notion_search',
      description: 'Search the Notion pages and databases that the user allowed for this session.',
      action: 'read',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1 } },
        required: ['query'],
        additionalProperties: false,
      },
      // Results are verified against live page structure, so search also needs fetch.
      requiredUpstreamTools: ['notion-search', 'notion-fetch'],
    },
    {
      name: 'notion_fetch',
      description: 'Read a Notion page or database that the user allowed for this session.',
      action: 'read',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Page or database URL or ID' } },
        required: ['id'],
        additionalProperties: false,
      },
      requiredUpstreamTools: ['notion-fetch'],
    },
    {
      name: 'notion_query_database',
      description: 'List rows of a Notion database that the user allowed for this session.',
      action: 'read',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Database URL or ID' } },
        required: ['id'],
        additionalProperties: false,
      },
      requiredUpstreamTools: ['notion-query-data-sources', 'notion-fetch'],
    },
  ],
  // The Notion token has the full rights of the account, so this list is the only read-only guard.
  upstreamAllowlist: [
    { upstreamName: 'notion-fetch', action: 'read' },
    { upstreamName: 'notion-search', action: 'read' },
    // Call this only with mode 'rows'.
    { upstreamName: 'notion-query-data-sources', action: 'read' },
  ],
};
