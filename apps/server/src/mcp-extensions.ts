import { isPlainObject } from '@scopemcp/core';

export const UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';

export interface UiResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  html: string;
  _meta?: Record<string, unknown>;
}

export type InputRequest = {
  method: 'elicitation/create';
  params:
    | { mode?: 'form'; message: string; requestedSchema: Record<string, unknown> }
    | { mode: 'url'; message: string; url: string; elicitationId?: string };
};

export class InputRequired {
  constructor(
    readonly inputRequests: Record<string, InputRequest>,
    readonly state: unknown,
  ) {}
}

export type InputAttempt =
  | { supported: true; result: InputRequired }
  | { supported: false; reason: 'protocol_version' | 'client_capability' };

export interface McpToolContext {
  userId: string;
  clientId: string;
  sessionId: string;
  args: Record<string, unknown>;
  resumed: { responses: Record<string, unknown>; state: unknown } | null;
  requestInput(requests: Record<string, InputRequest>, state?: unknown): InputAttempt;
}

export interface McpToolHandler {
  tool: {
    name: string;
    title?: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  call(
    ctx: McpToolContext,
  ): Record<string, unknown> | InputRequired | Promise<Record<string, unknown> | InputRequired>;
}

export function clientSupports(caps: unknown, request: InputRequest): boolean {
  if (!isPlainObject(caps) || !isPlainObject(caps.elicitation)) return false;
  const { elicitation } = caps;
  if (request.params.mode === 'url') return clientSupportsUrlElicitation(caps);
  return (
    isPlainObject(elicitation.form) ||
    (!Object.hasOwn(elicitation, 'form') && !Object.hasOwn(elicitation, 'url'))
  );
}

export function validateExtensions(
  tools: readonly McpToolHandler[],
  resources: readonly UiResource[],
  reservedNames: readonly string[],
): void {
  const names = new Set(reservedNames);
  for (const { tool } of tools) {
    if (names.has(tool.name)) throw new Error(`Duplicate or reserved MCP tool name: ${tool.name}`);
    names.add(tool.name);
  }

  const uris = new Set<string>();
  for (const { uri, html } of resources) {
    if (!uri.startsWith('ui://') || typeof html !== 'string' || uris.has(uri)) {
      throw new Error(`Invalid or duplicate MCP UI resource: ${uri}`);
    }
    uris.add(uri);
  }
}

export const APPROVAL_CARD_META_KEY = 'scopemcp/approvalCard';

export function clientSupportsUi(caps: unknown): boolean {
  if (!isPlainObject(caps) || !isPlainObject(caps.extensions)) return false;
  const ui = caps.extensions[UI_EXTENSION_ID];
  return (
    isPlainObject(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(MCP_APP_MIME_TYPE)
  );
}

export function clientSupportsUrlElicitation(caps: unknown): boolean {
  return (
    isPlainObject(caps) && isPlainObject(caps.elicitation) && isPlainObject(caps.elicitation.url)
  );
}
