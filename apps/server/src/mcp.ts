import { randomUUID } from 'node:crypto';
import {
  type AdapterRegistry,
  argumentsDigest,
  collectCrossServiceGrants,
  foreignServices,
  hasHostSessionMeta,
  isPlainObject,
  isProfileSlug,
  maskCrossServiceText,
  OPAQUE_ERROR,
  type RequestStatePayload,
  runAdapterTool,
  type SessionBinding,
  SessionResolver,
  type StatusTicketPayload,
  signedClientKey,
  splitSessionTokenArg,
  withSessionTokenArg,
  writeAuditLog,
} from '@scopemcp/core';
import type { Context, Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { APPROVAL_CARD_URI } from './approval-card.js';
import { createExpansionRequest } from './approvals.js';
import { bindSetupUrl, issueBindTicket } from './bind.js';
import { adapterStatuses } from './control-plane.js';
import {
  APPROVAL_CARD_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  clientSupports,
  clientSupportsUi,
  clientSupportsUrlElicitation,
  type InputRequest,
  InputRequired,
  MCP_APP_MIME_TYPE,
  UI_EXTENSION_ID,
} from './mcp-extensions.js';
import { authenticateBearer, profileMetadataUrl, profileResource } from './oauth.js';
import { recordOnboardingMilestone } from './onboarding.js';
import {
  classifyProtocolVersion,
  classifyRpcMethod,
  hashPrefix,
  httpMethodClass,
  type McpEndpoint,
  metaSummary,
  mrtrSummary,
  type ProtocolEvent,
} from './protocol-debug.js';
import {
  approvalOutcome,
  bindOutcome,
  statusBindingForSession,
  statusOutcome,
  summaryText,
} from './scope-approval.js';
import { sha256Hex } from './security.js';
import { createTransportSessionStore } from './transport-sessions.js';

const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MCP_2026_VERSION = '2026-07-28';
const SUPPORTED_PROTOCOL_VERSIONS = [MCP_2026_VERSION, ...LEGACY_PROTOCOL_VERSIONS];
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO = { name: 'scopemcp', version: '0.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
// MCP 2026-07-28 result envelope fields. Legacy 2025-* results never carry them.
const COMPLETE_RESULT = {
  resultType: 'complete',
  _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
} as const;
const CACHE_FIELDS = { ttlMs: 0, cacheScope: 'private' } as const;
const HEADER_MISMATCH = -32020;
const BASE64_SENTINEL = /^=\?base64\?(.*)\?=$/s;
const CANONICAL_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const SCOPE_STATUS_TOOL = {
  name: 'scope_status',
  description: 'Check the gateway, adapter connections, and scope binding for this conversation.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

const SCOPE_SETUP_TOOL = {
  name: 'scope_setup',
  description:
    'Get a one-time link where the user chooses which documents this conversation may read.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

type AdapterManifest = NonNullable<ReturnType<AdapterRegistry['get']>>['manifest'];
const SCOPE_REQUEST_EXPANSION_NAME = 'scope_request_expansion';
const SCOPE_SETUP_STATUS_NAME = 'scope_setup_status';
const APPROVAL_TOOL_META = { ui: { resourceUri: APPROVAL_CARD_URI } };
const SCOPE_SETUP_STATUS_TOOL = {
  name: SCOPE_SETUP_STATUS_NAME,
  description:
    'Used by the ScopeMCP approval card to check whether the user finished in the ScopeMCP web page.',
  inputSchema: {
    type: 'object',
    properties: { ticket: { type: 'string', maxLength: 2048 } },
    required: ['ticket'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: APPROVAL_CARD_URI, visibility: ['app'] } },
};
const STATUS_EXPIRED = Object.freeze({
  content: [{ type: 'text', text: 'EXPIRED: this approval check is no longer available.' }],
  structuredContent: { status: 'expired' },
  isError: false,
});
const conversationKey = ({ bindingKind, externalKey }: SessionBinding) =>
  JSON.stringify(['conversation', bindingKind, externalKey]);
const SCOPE_APPROVAL_INPUT = 'scope_approval';

export const RESERVED_TOOL_NAMES = [
  SCOPE_STATUS_TOOL.name,
  SCOPE_SETUP_TOOL.name,
  SCOPE_REQUEST_EXPANSION_NAME,
  SCOPE_SETUP_STATUS_NAME,
];
/** Accepts Google Drive file and folder IDs and Notion UUIDs in one flat selector. */
const MIXED_RESOURCE_ID = '^[A-Za-z0-9_-]{1,128}$';

/**
 * Builds scope_request_expansion for the user's configured and active adapters. A single adapter
 * advertises its own selector schema. Several adapters share one flat selector, without schema
 * combinators, whose resourceType is the union of theirs. Execution still validates the request
 * against the named adapter's own selector schema.
 */
function expansionTool(manifests: readonly AdapterManifest[]) {
  const [only] = manifests;
  const selector =
    manifests.length === 1 && only
      ? only.selectorSchema
      : {
          type: 'object',
          properties: {
            resourceId: {
              type: 'string',
              pattern: MIXED_RESOURCE_ID,
              description:
                'A Google Drive file or folder ID (case-sensitive) or a Notion page or database UUID.',
            },
            resourceType: {
              enum: [
                ...new Set(
                  manifests.flatMap(({ selectorSchema }) => {
                    const properties = selectorSchema.properties as
                      | Record<string, { enum?: unknown[] }>
                      | undefined;
                    return properties?.resourceType?.enum ?? [];
                  }),
                ),
              ],
            },
            includeDescendants: { type: 'boolean' },
          },
          required: ['resourceId', 'resourceType', 'includeDescendants'],
          additionalProperties: false,
        };
  return {
    name: SCOPE_REQUEST_EXPANSION_NAME,
    description:
      'Ask the user to approve one more document for this conversation. Access is granted only after the user approves it in the ScopeMCP web UI.',
    inputSchema: {
      type: 'object',
      properties: {
        adapterId: { type: 'string', enum: manifests.map(({ id }) => id) },
        selector,
        reason: { type: 'string', minLength: 1, maxLength: 500 },
      },
      required: ['adapterId', 'selector', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

/**
 * Decodes an Mcp-Name header value. Plain values are returned unchanged. The MCP
 * 2026-07-28 `=?base64?...?=` sentinel must wrap nonempty canonical standard Base64
 * of valid UTF-8; anything else that starts like a sentinel is malformed (undefined).
 */
function decodeMcpName(value: string): string | undefined {
  if (!value.startsWith('=?base64?')) return value;
  const payload = BASE64_SENTINEL.exec(value)?.[1];
  if (!payload || !CANONICAL_BASE64.test(payload)) return undefined;
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.toString('base64') !== payload) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function rpcError(code: number, message: string, id: string | number | null = null) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function registerMcp(app: Hono, ctx: GatewayContext) {
  const sessions = new SessionResolver(ctx.db);
  const discoverCapabilities = ctx.uiResources.length
    ? {
        ...CAPABILITIES,
        resources: { listChanged: false },
        extensions: { [UI_EXTENSION_ID]: {} },
      }
    : CAPABILITIES;
  /**
   * Reads the adapter statuses and a session's grants of configured and active adapters from
   * one database snapshot, so a reconnect or disconnect committed in between (for example by
   * another process sharing the database) cannot pair a dormant grant with a newly active
   * account. Dormant rules are excluded from every MCP output and masking grant (D9, D11).
   */
  const readGrants = (userId: string, sessionId: string | null) =>
    ctx.db.transaction(() => {
      const statuses = adapterStatuses(ctx, userId);
      const available = new Set(
        statuses.filter(({ status }) => status === 'active').map(({ id }) => id),
      );
      const session = sessionId ? sessions.lookupById(userId, sessionId) : null;
      const rules = session?.rules.filter((rule) => available.has(rule.adapterId)) ?? [];
      return { statuses, session, rules };
    });
  const transportSessions = createTransportSessionStore(ctx.db, ctx.transportSessionLimitPerUser);
  const manageUrl = `${ctx.publicBaseUrl}/ui/sessions`;
  const resolutionMessages = {
    AMBIGUOUS_SESSION_META:
      'this request sent both _meta["com.anthropic/session"] and _meta["openai/session"], so ScopeMCP will not pick a conversation scope.',
    SESSION_REQUIRED: `send _meta["com.anthropic/session"], _meta["openai/session"], or a session_token. Create a signed session or a Profile URL (/mcp/p/<slug>) at ${manageUrl}.`,
    PROFILE_NOT_FOUND: 'this Profile URL has no matching profile.',
    INVALID_SESSION_TOKEN: 'the signed session code is invalid.',
    SESSION_HOPPING_DETECTED: 'this request tried to use a different session binding.',
  };

  function resolveCall(
    { userId, clientId }: NonNullable<ReturnType<typeof authenticateBearer>>,
    profileSlug: string | null,
    params: unknown,
    { present, token: sessionToken }: ReturnType<typeof splitSessionTokenArg>,
    transportId: string | undefined,
    knownTool: boolean,
  ) {
    const hopping = (sessionId: string | null) =>
      ({ error: 'SESSION_HOPPING_DETECTED', sessionId }) as const;
    if (profileSlug !== null) {
      if (present) return hopping(null);
      const session = sessions.lookup(userId, {
        bindingKind: 'profile_url',
        externalKey: profileSlug,
      });
      if (!session) return { error: 'PROFILE_NOT_FOUND', sessionId: null } as const;
      return { session, binding: null };
    }

    if (!present) {
      const binding = sessions.resolve(params);
      if (!binding) return { error: 'SESSION_REQUIRED', sessionId: null } as const;
      if ('error' in binding) return { error: binding.error, sessionId: null };
      return { session: sessions.lookup(userId, binding), binding };
    }

    if (hasHostSessionMeta(params)) return hopping(null);
    const sessionId = ctx.upstream.sessionTokens.verify(userId, sessionToken);
    const session = sessionId ? sessions.lookupById(userId, sessionId) : null;
    if (!sessionId || session?.bindingKind !== 'signed_token') {
      return { error: 'INVALID_SESSION_TOKEN', sessionId: null } as const;
    }

    const transportHash = transportId ? sha256Hex(transportId) : null;
    const previous = transportHash
      ? transportSessions.get(userId, clientId, transportHash)
      : undefined;
    if (previous !== undefined && previous !== sessionId) return hopping(sessionId);
    // Unknown tools are still checked for hopping above, but must not claim a client or
    // record a transport, so a mistyped tool name cannot change later binding decisions.
    const mutate = knownTool && session.status === 'active';
    if (session.externalKey !== signedClientKey(sessionId, clientId)) {
      if (session.externalKey !== sessionId) return hopping(sessionId);
      if (mutate && !sessions.claimSignedClient(userId, sessionId, clientId, ctx.now())) {
        return hopping(sessionId);
      }
    }
    if (mutate && transportHash && previous === undefined) {
      transportSessions.record(userId, clientId, transportHash, sessionId);
    }
    return { session, binding: null };
  }

  type Diagnostics = {
    outcome: string;
    http?: 'invalid_token' | 'method_not_allowed';
    method?: unknown;
    params?: unknown;
    toolName?: string;
    protocolVersion?: string;
    sessionTokenPresent?: boolean;
    issuedTransportId?: string;
  };

  async function handleMcp(c: Context, profileSlug: string | null) {
    const diagnostics: Diagnostics = { outcome: 'UNHANDLED' };
    const response = await dispatchMcp(c, profileSlug, diagnostics);
    if (ctx.protocolLog) ctx.protocolLog(mcpEvent(c, profileSlug, response.status, diagnostics));
    return response;
  }

  function mcpEvent(
    c: Context,
    profileSlug: string | null,
    status: number,
    diagnostics: Diagnostics,
  ): ProtocolEvent {
    const endpoint: McpEndpoint = profileSlug === null ? '/mcp' : '/mcp/p/:slug';
    const transportId = c.req.header('Mcp-Session-Id');
    const mcpSessionIdHash = transportId === undefined ? null : hashPrefix(transportId);
    if (diagnostics.http) {
      return {
        event: 'mcp.http',
        endpoint,
        httpMethod: httpMethodClass(c.req.method),
        status: diagnostics.http === 'invalid_token' ? 401 : 405,
        error: diagnostics.http,
        authorizationPresent: c.req.header('Authorization') !== undefined,
        mcpSessionIdHash,
      };
    }
    const { toolName, protocolVersion, sessionTokenPresent, issuedTransportId } = diagnostics;
    const rpcMethod = classifyRpcMethod(diagnostics.method);
    return {
      event: 'mcp.rpc',
      endpoint,
      status,
      rpcMethod,
      ...(rpcMethod === 'tools/call' ? mrtrSummary(diagnostics.params) : {}),
      outcome: diagnostics.outcome,
      ...(toolName === undefined ? {} : { toolName }),
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      ...(sessionTokenPresent === undefined ? {} : { sessionTokenPresent }),
      ...metaSummary(diagnostics.params),
      mcpSessionIdHash,
      ...(issuedTransportId === undefined
        ? {}
        : { issuedMcpSessionIdHash: hashPrefix(issuedTransportId) }),
    };
  }

  async function dispatchMcp(c: Context, profileSlug: string | null, diagnostics: Diagnostics) {
    const resource = profileSlug === null ? ctx.mcpResource : profileResource(ctx, profileSlug);
    const token = authenticateBearer(c, ctx, resource);
    if (!token) {
      diagnostics.http = 'invalid_token';
      const metadata =
        profileSlug === null
          ? `${ctx.publicBaseUrl}/.well-known/oauth-protected-resource/mcp`
          : profileMetadataUrl(ctx, profileSlug);
      const error = c.req.header('Authorization') !== undefined ? ', error="invalid_token"' : '';
      c.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${error}`);
      return c.json({ error: 'invalid_token' }, 401);
    }

    c.header('Cache-Control', 'no-store');
    if (c.req.method !== 'POST') {
      diagnostics.http = 'method_not_allowed';
      c.header('Allow', 'POST');
      return c.json({ error: 'method_not_allowed' }, 405);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      diagnostics.outcome = 'PARSE_ERROR';
      return c.json(rpcError(-32700, 'Parse error'), 400);
    }
    diagnostics.outcome = 'INVALID_REQUEST';
    if (Array.isArray(body)) return c.json(rpcError(-32600, 'Invalid request'), 400);
    const request = asObject(body);
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return c.json(rpcError(-32600, 'Invalid request'));
    }

    // Transport session IDs are advisory. Every request authenticates independently.
    const { id, method } = request;
    diagnostics.method = method;
    diagnostics.params = request.params;
    const params = asObject(request.params);
    const meta = asObject(params?._meta);
    const versionHeader = c.req.header('MCP-Protocol-Version');
    const methodHeader = c.req.header('Mcp-Method');
    const nameHeader = c.req.header('Mcp-Name');
    const metaVersion =
      meta && Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)
        ? meta[PROTOCOL_VERSION_META_KEY]
        : undefined;
    const declaredVersion = versionHeader ?? metaVersion;
    diagnostics.protocolVersion = classifyProtocolVersion(
      declaredVersion,
      SUPPORTED_PROTOCOL_VERSIONS,
    );
    // Optional mirrored headers may be omitted, but a present header must match the body
    // exactly (case-sensitive) before anything is dispatched or mutated.
    const nameValue = params?.name;
    const mismatch =
      (versionHeader !== undefined && metaVersion !== undefined && versionHeader !== metaVersion) ||
      (methodHeader !== undefined && methodHeader !== method) ||
      (nameHeader !== undefined &&
        (typeof nameValue !== 'string' || decodeMcpName(nameHeader) !== nameValue));
    const validId = id === null || typeof id === 'number' || typeof id === 'string';
    if (mismatch) {
      diagnostics.outcome = 'HEADER_MISMATCH';
      return c.json(rpcError(HEADER_MISMATCH, 'Header mismatch', validId ? id : null), 400);
    }

    if (!Object.hasOwn(request, 'id')) {
      diagnostics.outcome = 'NOTIFICATION_ACCEPTED';
      return c.body(null, 202);
    }
    if (!validId) return c.json(rpcError(-32600, 'Invalid request'));
    diagnostics.outcome = 'OK';
    const mcp2026 = declaredVersion === MCP_2026_VERSION;
    const respond = (result: Record<string, unknown>) => c.json({ jsonrpc: '2.0', id, result });
    // tools/list and tools/call results get the 2026-07-28 envelope only when this request
    // declared 2026-07-28. Other requests keep the exact legacy shape.
    const respondTool = (result: Record<string, unknown>) =>
      respond(
        mcp2026
          ? {
              ...result,
              ...COMPLETE_RESULT,
              _meta: { ...asObject(result._meta), ...COMPLETE_RESULT._meta },
            }
          : result,
      );

    switch (method) {
      case 'server/discover':
        return respond({
          ...COMPLETE_RESULT,
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          capabilities: discoverCapabilities,
          ...CACHE_FIELDS,
        });
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && LEGACY_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LEGACY_PROTOCOL_VERSIONS[0];
        const transportId = randomUUID();
        diagnostics.protocolVersion = protocolVersion;
        diagnostics.issuedTransportId = transportId;
        c.header('Mcp-Session-Id', transportId);
        return respond({ protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO });
      }
      case 'ping':
        return respond({});
      case 'resources/list': {
        if (!mcp2026 || !ctx.uiResources.length) break;
        const resources = ctx.uiResources.map(({ uri, name, title, description, _meta }) => ({
          uri,
          name,
          ...(title !== undefined && { title }),
          ...(description !== undefined && { description }),
          mimeType: MCP_APP_MIME_TYPE,
          ...(_meta && { _meta }),
        }));
        return respond({ resources, ...CACHE_FIELDS, ...COMPLETE_RESULT });
      }
      case 'resources/read': {
        if (!mcp2026 || !ctx.uiResources.length) break;
        if (typeof params?.uri !== 'string') {
          diagnostics.outcome = 'INVALID_PARAMS';
          return c.json(rpcError(-32602, 'Invalid params', id));
        }
        const entry = ctx.uiResources.find(({ uri }) => uri === params.uri);
        if (!entry) {
          diagnostics.outcome = 'RESOURCE_NOT_FOUND';
          return c.json(rpcError(-32002, 'Resource not found', id));
        }
        const { uri, html, _meta } = entry;
        return respond({
          contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: html, ...(_meta && { _meta }) }],
          ...CACHE_FIELDS,
          ...COMPLETE_RESULT,
        });
      }
      case 'tools/list': {
        if (request.params === undefined || params) {
          recordOnboardingMilestone(ctx, token, 'tools_list');
        }
        // Only configured and active adapters are advertised (D11).
        const active = adapterStatuses(ctx, token.userId)
          .filter(({ status }) => status === 'active')
          .flatMap(({ id }) => {
            const manifest = ctx.adapters.get(id)?.manifest;
            return manifest ? [manifest] : [];
          });
        const exposed = active
          .flatMap(({ exposedTools }) => exposedTools)
          .map(({ name, description, inputSchema, action }) => ({
            name,
            description,
            inputSchema,
            annotations: {
              readOnlyHint: action === 'read',
              destructiveHint: action !== 'read',
              openWorldHint: false,
            },
          }));
        const tools = [
          SCOPE_STATUS_TOOL,
          ...(active.length
            ? mcp2026
              ? [
                  { ...SCOPE_SETUP_TOOL, _meta: APPROVAL_TOOL_META },
                  { ...expansionTool(active), _meta: APPROVAL_TOOL_META },
                  SCOPE_SETUP_STATUS_TOOL,
                ]
              : [SCOPE_SETUP_TOOL, expansionTool(active)]
            : []),
          ...ctx.mcpTools.map(({ tool }) => tool),
          ...exposed,
        ];
        const listed =
          profileSlug === null
            ? tools.map((tool) => ({
                ...tool,
                inputSchema: withSessionTokenArg(tool.inputSchema),
              }))
            : tools;
        return respond(
          mcp2026 ? { tools: listed, ...CACHE_FIELDS, ...COMPLETE_RESULT } : { tools: listed },
        );
      }
      case 'tools/call': {
        if (
          typeof params?.name === 'string' &&
          params.name.length > 0 &&
          (params.arguments === undefined || asObject(params.arguments))
        ) {
          recordOnboardingMilestone(ctx, token, 'tools_call');
        }
        const name = params?.name;
        const adapter = ctx.adapters
          .ids()
          .map((id) => ctx.adapters.get(id))
          .find((entry) => entry?.manifest.exposedTools.some((tool) => tool.name === name));
        const spec = adapter?.manifest.exposedTools.find((tool) => tool.name === name);
        const handler = ctx.mcpTools.find(({ tool }) => tool.name === name);
        const gatewayName =
          handler?.tool.name ??
          RESERVED_TOOL_NAMES.find(
            (tool) => tool === name && (mcp2026 || tool !== SCOPE_SETUP_STATUS_NAME),
          );
        const toolName = gatewayName ?? spec?.name ?? 'unknown';
        const knownTool = gatewayName !== undefined || spec !== undefined;
        diagnostics.toolName = toolName;
        const started = performance.now();
        const ts = ctx.now();
        const audit = (
          decision: 'ALLOW' | 'DENY',
          reasonCode: string,
          sessionId: string | null,
        ) => {
          diagnostics.outcome = reasonCode;
          return writeAuditLog(ctx.db, {
            ts,
            userId: token.userId,
            sessionId,
            adapterId: adapter?.manifest.id ?? 'gateway',
            tool: toolName,
            action: spec?.action ?? 'admin',
            decision,
            reasonCode,
            latencyMs: Math.round(performance.now() - started),
          });
        };
        const tokenArg = splitSessionTokenArg(params?.arguments);
        const { args } = tokenArg;
        diagnostics.sessionTokenPresent = tokenArg.present;
        if (name === SCOPE_SETUP_STATUS_NAME && mcp2026) {
          const outcome = statusOutcome(ctx, token.userId, profileSlug, request.params, tokenArg);
          if (outcome.status === 'expired') {
            audit('DENY', 'STATUS_TICKET_INVALID', null);
            return respondTool(STATUS_EXPIRED);
          }
          audit('ALLOW', 'SETUP_STATUS', null);
          const { status } = outcome;
          if (status === 'approved') {
            return respondTool({
              content: [
                {
                  type: 'text',
                  text: `APPROVED: the user allowed ${summaryText(ctx, outcome.allowed)}.`,
                },
              ],
              structuredContent: { status, allowed: outcome.allowed },
              isError: false,
            });
          }
          return respondTool({
            content: [
              {
                type: 'text',
                text:
                  status === 'pending'
                    ? 'PENDING: waiting for the user in ScopeMCP.'
                    : 'DENIED: the user denied the request.',
              },
            ],
            structuredContent: { status },
            isError: false,
          });
        }
        const transportId = c.req.header('Mcp-Session-Id');
        const plainArgs = isPlainObject(args) ? args : {};
        const stateBinding = (sessionId: string) => ({
          userId: token.userId,
          clientId: token.clientId,
          toolName,
          argsDigest: argumentsDigest(plainArgs),
          sessionId,
        });
        const resolve = (mutate: boolean) =>
          resolveCall(token, profileSlug, request.params, tokenArg, transportId, mutate);
        let resolved: ReturnType<typeof resolveCall>;
        let opened: RequestStatePayload | null = null;
        let inputResponses: Record<string, unknown> = {};
        if (
          mcp2026 &&
          (handler || name === SCOPE_SETUP_TOOL.name || name === SCOPE_REQUEST_EXPANSION_NAME) &&
          params &&
          (Object.hasOwn(params, 'requestState') || Object.hasOwn(params, 'inputResponses'))
        ) {
          const invalidState = () => {
            diagnostics.outcome = 'INVALID_REQUEST_STATE';
            return c.json(rpcError(-32602, 'Invalid request state', id));
          };
          const { requestState } = params;
          if (typeof requestState !== 'string') return invalidState();
          if (Object.hasOwn(params, 'inputResponses')) {
            const responses = params.inputResponses;
            if (!isPlainObject(responses) || !Object.values(responses).every(isPlainObject)) {
              return invalidState();
            }
            inputResponses = responses;
          }

          // Validate against the current session before claiming it or recording its transport.
          // Share a transaction so another Node process cannot change the binding between reads.
          const retry = ctx.db.transaction(
            () => {
              const dry = resolve(false);
              if (dry.error) return null;
              const retryKey =
                name === SCOPE_SETUP_TOOL.name
                  ? dry.binding && conversationKey(dry.binding)
                  : dry.session?.status === 'active' && dry.session.id;
              if (!retryKey) return null;
              let state: RequestStatePayload | null;
              try {
                state = ctx.upstream.requestStates.open(stateBinding(retryKey), requestState, ts);
              } catch {
                return null;
              }
              return state && { state, resolved: resolve(knownTool) };
            },
            { behavior: 'immediate' },
          );
          if (!retry) return invalidState();
          ({ state: opened, resolved } = retry);
        } else {
          resolved = resolve(knownTool);
        }
        const fallbackRequested = profileSlug !== null || tokenArg.present;
        if (!knownTool && (!fallbackRequested || !resolved.error)) {
          audit(
            'DENY',
            'UNKNOWN_TOOL',
            resolved.error ? resolved.sessionId : (resolved.session?.id ?? null),
          );
          return c.json(rpcError(-32602, 'Unknown tool', id));
        }
        if (resolved.error) {
          const { error, sessionId } = resolved;
          audit('DENY', error, sessionId);
          return respondTool({
            content: [{ type: 'text', text: `${error}: ${resolutionMessages[error]}` }],
            structuredContent: { error, ...(error === 'SESSION_REQUIRED' ? { manageUrl } : {}) },
            isError: true,
          });
        }
        const { binding, session } = resolved;
        const rateLimited = () => {
          audit('DENY', 'RATE_LIMITED', session?.id ?? null);
          return respondTool({
            content: [
              {
                type: 'text',
                text: 'RATE_LIMITED: too many setup links were requested for this conversation or user. Try again in up to 15 minutes.',
              },
            ],
            structuredContent: { error: 'RATE_LIMITED' },
            isError: true,
          });
        };
        const notConfigured = () => {
          if (!binding) {
            audit('DENY', 'SCOPE_NOT_CONFIGURED', session?.id ?? null);
            return respondTool({
              content: [
                {
                  type: 'text',
                  text: `SCOPE_NOT_CONFIGURED: choose a document scope at ${manageUrl}.`,
                },
              ],
              structuredContent: { error: 'SCOPE_NOT_CONFIGURED', manageUrl },
              isError: true,
            });
          }
          const ticket = issueBindTicket(ctx, token.userId, binding);
          if (ticket.error) return rateLimited();
          const setupUrl = bindSetupUrl(ctx, ticket.token);
          audit('DENY', 'SCOPE_NOT_CONFIGURED', session?.id ?? null);
          return respondTool({
            content: [
              {
                type: 'text',
                text: `SCOPE_NOT_CONFIGURED: this conversation has no document scope yet. Ask the user to open ${setupUrl} to choose one.`,
              },
            ],
            structuredContent: {
              error: 'SCOPE_NOT_CONFIGURED',
              setupUrl,
              expiresAt: ticket.expiresAt,
            },
            isError: true,
          });
        };

        if (session?.bindingKind === 'signed_token' && session.status !== 'active') {
          return notConfigured();
        }
        if (handler) {
          if (session?.status !== 'active') return notConfigured();
          const { id: sessionId } = session;
          const caps = meta?.[CLIENT_CAPABILITIES_META_KEY];
          const supports = (requests: Record<string, InputRequest>) =>
            Object.values(requests).every((input) => clientSupports(caps, input));
          try {
            // Capture the binding before the handler can change its arguments.
            const binding = mcp2026 ? stateBinding(sessionId) : null;
            const outcome = await handler.call({
              userId: token.userId,
              clientId: token.clientId,
              sessionId,
              args: plainArgs,
              resumed: opened && {
                responses: Object.fromEntries(
                  opened.keys
                    .filter((key) => Object.hasOwn(inputResponses, key))
                    .map((key) => [key, inputResponses[key]]),
                ),
                state: opened.state,
              },
              requestInput(requests, state) {
                if (!Object.keys(requests).length)
                  throw new Error('At least one input request is required');
                if (!mcp2026) return { supported: false, reason: 'protocol_version' };
                if (!supports(requests)) return { supported: false, reason: 'client_capability' };
                return { supported: true, result: new InputRequired(requests, state ?? null) };
              },
            });
            if (outcome instanceof InputRequired) {
              const keys = Object.keys(outcome.inputRequests);
              if (!binding || !keys.length || !supports(outcome.inputRequests)) {
                throw new Error('Unsupported input request returned by handler');
              }
              const requestState = ctx.upstream.requestStates.seal(
                binding,
                { keys, state: outcome.state },
                ctx.now(),
              );
              audit('ALLOW', 'INPUT_REQUIRED', sessionId);
              return respond({
                resultType: 'input_required',
                inputRequests: outcome.inputRequests,
                requestState,
                _meta: COMPLETE_RESULT._meta,
              });
            }
            audit('ALLOW', 'OK', sessionId);
            return respondTool(outcome);
          } catch {
            audit('DENY', 'HANDLER_ERROR', sessionId);
            return c.json(rpcError(-32603, 'Internal error', id));
          }
        }
        const caps = meta?.[CLIENT_CAPABILITIES_META_KEY];
        const requestUrl =
          mcp2026 &&
          clientSupportsUrlElicitation(caps) &&
          (!opened || asObject(inputResponses[SCOPE_APPROVAL_INPUT])?.action === 'accept');
        const cardMeta = (payload: StatusTicketPayload, expiresAt: number) =>
          mcp2026 && clientSupportsUi(caps)
            ? {
                _meta: {
                  [APPROVAL_CARD_META_KEY]: {
                    statusTicket: ctx.upstream.statusTickets.seal(token.userId, payload, expiresAt),
                  },
                },
              }
            : {};
        const elicitUrl = (key: string, url: string, message: string, state: unknown) => {
          audit('ALLOW', 'INPUT_REQUIRED', session?.id ?? null);
          return respond({
            resultType: 'input_required',
            inputRequests: {
              [SCOPE_APPROVAL_INPUT]: {
                method: 'elicitation/create',
                params: { mode: 'url', message, url },
              },
            },
            requestState: ctx.upstream.requestStates.seal(
              stateBinding(key),
              { keys: [SCOPE_APPROVAL_INPUT], state },
              ctx.now(),
            ),
            _meta: COMPLETE_RESULT._meta,
          });
        };

        if (name === SCOPE_SETUP_TOOL.name) {
          if (!binding) {
            if (session?.status !== 'active') return notConfigured();
            audit('ALLOW', 'SCOPE_MANAGED_IN_UI', session.id);
            return respondTool({
              content: [
                { type: 'text', text: `Manage this session's document scope at ${manageUrl}.` },
              ],
              structuredContent: { manageUrl },
              isError: false,
            });
          }
          const statusBinding = { kind: binding.bindingKind, key: binding.externalKey };
          let rawTicket: string;
          let expiresAt: number;
          if (opened) {
            const state = asObject(opened.state);
            if (state?.kind !== 'bind' || typeof state.token !== 'string') {
              return c.json(rpcError(-32602, 'Invalid request state', id));
            }
            rawTicket = state.token;
            const outcome = ctx.db.transaction(() =>
              bindOutcome(ctx, token.userId, sha256Hex(rawTicket), statusBinding),
            );
            if (outcome.status === 'approved') {
              audit('ALLOW', 'SCOPE_SAVED', session?.id ?? null);
              return respondTool({
                content: [
                  {
                    type: 'text',
                    text: `SAVED: the user allowed ${summaryText(ctx, outcome.allowed)}.`,
                  },
                ],
                structuredContent: { status: 'SAVED', allowed: outcome.allowed },
                isError: false,
              });
            }
            if (outcome.status !== 'pending') {
              audit('DENY', 'SETUP_LINK_EXPIRED', session?.id ?? null);
              return respondTool({
                content: [
                  {
                    type: 'text',
                    text: 'SETUP_LINK_EXPIRED: the link expired before the user saved a scope. Call scope_setup again for a new link.',
                  },
                ],
                structuredContent: { error: 'SETUP_LINK_EXPIRED' },
                isError: true,
              });
            }
            expiresAt = outcome.expiresAt;
          } else {
            const ticket = issueBindTicket(ctx, token.userId, binding);
            if (ticket.error) return rateLimited();
            ({ token: rawTicket, expiresAt } = ticket);
          }
          const setupUrl = bindSetupUrl(ctx, rawTicket);
          if (requestUrl) {
            return elicitUrl(
              conversationKey(binding),
              setupUrl,
              'Open ScopeMCP to choose what this conversation may read.',
              { kind: 'bind', token: rawTicket },
            );
          }
          audit(
            'ALLOW',
            opened ? 'BIND_TICKET_PENDING' : 'BIND_TICKET_ISSUED',
            session?.id ?? null,
          );
          return respondTool({
            content: [
              {
                type: 'text',
                text: `Ask the user to open this link within 15 minutes to choose what this conversation may read: ${setupUrl}`,
              },
            ],
            structuredContent: { setupUrl, expiresAt },
            isError: false,
            ...cardMeta(
              { ref: { kind: 'bind', ticketHash: sha256Hex(rawTicket) }, binding: statusBinding },
              expiresAt,
            ),
          });
        }

        if (name === SCOPE_REQUEST_EXPANSION_NAME) {
          if (session?.status !== 'active') return notConfigured();
          let requestId: string;
          let expiresAt: number;
          if (opened) {
            const state = asObject(opened.state);
            if (state?.kind !== 'approval' || typeof state.requestId !== 'string') {
              return c.json(rpcError(-32602, 'Invalid request state', id));
            }
            requestId = state.requestId;
            const outcome = ctx.db.transaction(() =>
              approvalOutcome(ctx, token.userId, requestId, { sessionId: session.id }),
            );
            if (outcome.status !== 'pending') {
              const status =
                outcome.status === 'approved'
                  ? 'APPROVED'
                  : outcome.status === 'denied'
                    ? 'DENIED'
                    : 'EXPIRED';
              audit('ALLOW', status, session.id);
              const text =
                outcome.status === 'approved'
                  ? `APPROVED: the user approved request ${requestId}. This conversation may now read ${summaryText(ctx, outcome.allowed)}.`
                  : outcome.status === 'denied'
                    ? `DENIED: the user denied request ${requestId}. Access was not granted.`
                    : `EXPIRED: request ${requestId} expired before the user decided. Call scope_request_expansion again if the user still wants access.`;
              return respondTool({
                content: [{ type: 'text', text }],
                structuredContent: {
                  status,
                  requestId,
                  ...(outcome.status === 'approved' && { allowed: outcome.allowed }),
                },
                isError: false,
              });
            }
            expiresAt = outcome.expiresAt;
          } else {
            const request = createExpansionRequest(ctx, {
              userId: token.userId,
              sessionId: session.id,
              args,
            });
            if (request.error === 'SCOPE_NOT_CONFIGURED') return notConfigured();
            if (request.error === 'INVALID_REQUEST') {
              audit('DENY', 'INVALID_ARGS', session.id);
              return respondTool({
                content: [
                  {
                    type: 'text',
                    text: 'INVALID_REQUEST: give adapterId, a valid selector and a reason.',
                  },
                ],
                structuredContent: { error: 'INVALID_REQUEST' },
                isError: true,
              });
            }
            if (request.error === 'ALREADY_ALLOWED') {
              audit('DENY', 'ALREADY_ALLOWED', session.id);
              return respondTool({
                content: [
                  {
                    type: 'text',
                    text: 'ALREADY_ALLOWED: this conversation can already read that selector.',
                  },
                ],
                structuredContent: { error: 'ALREADY_ALLOWED' },
                isError: true,
              });
            }
            ({ requestId, expiresAt } = request);
          }
          const approvalUrl = `${ctx.publicBaseUrl}/ui/approvals/${requestId}`;
          if (requestUrl) {
            return elicitUrl(
              session.id,
              approvalUrl,
              'Open ScopeMCP to approve or deny access to one more document.',
              { kind: 'approval', requestId },
            );
          }
          diagnostics.outcome = 'PENDING_USER_APPROVAL';
          return respondTool({
            content: [
              {
                type: 'text',
                text: `PENDING_USER_APPROVAL: ask the user to open ${approvalUrl} to approve or deny request ${requestId}. Access is not granted until then.`,
              },
            ],
            structuredContent: { status: 'PENDING_USER_APPROVAL', requestId, approvalUrl },
            isError: false,
            ...cardMeta(
              { ref: { kind: 'approval', requestId }, binding: statusBindingForSession(session) },
              expiresAt,
            ),
          });
        }

        if (adapter && spec) {
          const adapterId = adapter.manifest.id;
          if (session?.status !== 'active') return notConfigured();
          const sessionId = session.id;
          /** The session's grants of configured and active adapters, read now. */
          const currentRules = () => {
            const grants = readGrants(token.userId, sessionId);
            return grants.session?.status === 'active' ? grants.rules : [];
          };
          // The grants and the account pin are read from one database snapshot, so a reconnect
          // committed in between (for example by another process sharing the database) cannot
          // pair old grants with a new account (D7).
          const snapshot = ctx.db.transaction(() => {
            const rules = currentRules().filter((rule) => rule.adapterId === adapterId);
            // Account-bound adapters pin this whole call to the connected account.
            if (!rules.length || adapter.manifest.authSpec.kind !== 'oauth2_gcp') {
              return { rules };
            }
            try {
              return {
                rules,
                accountPin: ctx.upstream.transport.pinAccount(token.userId, adapterId),
              };
            } catch {
              return { rules, pinFailed: true as const };
            }
          });
          const { rules } = snapshot;
          if (!rules.length) return notConfigured();
          if ('pinFailed' in snapshot) {
            audit('DENY', 'REAUTH_REQUIRED', sessionId);
            return respondTool({
              content: OPAQUE_ERROR.content.map((item) => ({ ...item })),
              isError: true,
            });
          }
          const accountPin = 'accountPin' in snapshot ? snapshot.accountPin : undefined;
          const result = await runAdapterTool({
            db: ctx.db,
            now: ctx.now,
            adapter,
            toolName: spec.name,
            args: isPlainObject(args) ? args : {},
            userId: token.userId,
            sessionId,
            rules,
            // Masking grants are read when the payload is delivered, so a grant revoked while
            // the upstream request was in flight no longer unmasks a reference (D9, D11).
            sessionRules: currentRules,
            transport: ctx.upstream.transport,
            sessionCaps: ctx.sessionCaps.forSession(sessionId),
            ...(accountPin && { accountPin }),
          });
          diagnostics.outcome = result.isError ? 'ADAPTER_ERROR' : 'ADAPTER_OK';
          return respondTool(result);
        }
        audit('ALLOW', 'OK', session?.id ?? null);
        const {
          statuses,
          session: grantSession,
          rules: visibleRules,
        } = readGrants(token.userId, session?.id ?? null);
        const labelServices = foreignServices('scope_status');
        const labelGrants = collectCrossServiceGrants(
          grantSession?.status === 'active' ? visibleRules : [],
          grantSession?.id ?? '',
        );
        const status = {
          gateway: { status: 'ok', version: SERVER_INFO.version, mcpUrl: resource },
          auth: { authenticated: true, clientId: token.clientId, scope: token.scope },
          adapters: statuses,
          session: session
            ? {
                binding: session.bindingKind,
                status: session.status,
                label: session.label,
                rules: visibleRules.map(
                  ({ adapterId, selectorType, selector, actions, displayLabel }) => ({
                    adapterId,
                    selectorType,
                    selector,
                    actions,
                    displayLabel: maskCrossServiceText(displayLabel, labelServices, labelGrants),
                  }),
                ),
              }
            : { binding: binding?.bindingKind, status: 'unbound' },
        };
        return respondTool({
          content: [{ type: 'text', text: JSON.stringify(status) }],
          structuredContent: status,
          isError: false,
        });
      }
    }
    diagnostics.outcome = 'METHOD_NOT_FOUND';
    return c.json(rpcError(-32601, 'Method not found', id));
  }

  app.on(['GET', 'POST', 'DELETE'], '/mcp', (c) => handleMcp(c, null));
  app.on(['GET', 'POST', 'DELETE'], '/mcp/p/:slug', (c) => {
    const slug = c.req.param('slug');
    if (!isProfileSlug(slug)) return c.json({ error: 'not_found' }, 404);
    return handleMcp(c, slug);
  });
}
