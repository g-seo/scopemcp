import type { AdapterManifest } from '@scopemcp/adapter-sdk';

export const manifest: AdapterManifest = {
  id: 'gdrive',
  displayName: 'Google Drive',
  upstreamEndpoint: 'https://drivemcp.googleapis.com/mcp/v1',
  authSpec: {
    kind: 'oauth2_gcp',
    scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid'],
  },
  selectorSchema: {
    type: 'object',
    properties: {
      // Drive IDs are case-sensitive. The literal 'root' alias is rejected in validRules.
      resourceId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      resourceType: { enum: ['file', 'folder'] },
      includeDescendants: { type: 'boolean' },
    },
    required: ['resourceId', 'resourceType', 'includeDescendants'],
    additionalProperties: false,
  },
  exposedTools: [
    {
      name: 'gdrive_search',
      description: 'Search the Google Drive files that the user allowed for this session.',
      action: 'read',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1 } },
        required: ['query'],
        additionalProperties: false,
      },
      // Every hit is verified against live metadata, so search also needs get_file_metadata.
      requiredUpstreamTools: ['search_files', 'get_file_metadata'],
    },
    {
      name: 'gdrive_read',
      description:
        'Read the body text of a Google Drive file that the user allowed for this session.',
      action: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Drive, Docs, Sheets or Slides URL or ID' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      requiredUpstreamTools: ['get_file_metadata', 'read_file_content'],
    },
  ],
  // The Google token can read the whole Drive, so this list is the only tool guard.
  upstreamAllowlist: [
    { upstreamName: 'get_file_metadata', action: 'read' },
    // Call this only with includeComments: false.
    { upstreamName: 'read_file_content', action: 'read' },
    { upstreamName: 'search_files', action: 'read' },
  ],
};
