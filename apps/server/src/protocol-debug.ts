import { ANTHROPIC_SESSION_META_KEY, isPlainObject, OPENAI_SESSION_META_KEY } from '@scopemcp/core';
import { sha256Hex } from './security.js';

/**
 * Opt-in protocol diagnostics (SCOPEMCP_DEBUG_PROTOCOL).
 *
 * Events hold metadata only. Every string field is either a fixed label from this
 * codebase, an allowlisted protocol value, a validated redirect hostname, or a 12-hex
 * SHA-256 prefix. Never add raw request, response, header, token or document values.
 */

export type ResourceClass = '/mcp' | '/mcp/p/:slug' | null;
export type McpEndpoint = '/mcp' | '/mcp/p/:slug';
export type AuthMethodClass = 'none' | 'client_secret_post' | 'client_secret_basic' | 'unknown';
export type GrantTypeClass = 'authorization_code' | 'refresh_token' | 'unknown' | null;
export type RpcMethodClass = (typeof RPC_METHODS)[number] | 'unknown' | null;
const HOST_SESSION_META_KEYS = [ANTHROPIC_SESSION_META_KEY, OPENAI_SESSION_META_KEY] as const;
// Recognized by presence only. Their values are never logged.
const KNOWN_META_KEYS = [
  ...HOST_SESSION_META_KEYS,
  'io.modelcontextprotocol/protocolVersion',
  'io.modelcontextprotocol/clientInfo',
  'io.modelcontextprotocol/clientCapabilities',
] as const;
export type HostSessionMetaKey = (typeof HOST_SESSION_META_KEYS)[number];
export type KnownMetaKey = (typeof KNOWN_META_KEYS)[number];

export type ProtocolEvent =
  | {
      event: 'oauth.discovery';
      endpoint:
        | '/.well-known/oauth-protected-resource'
        | '/.well-known/oauth-protected-resource/mcp'
        | '/.well-known/oauth-protected-resource/mcp/p/:slug'
        | '/.well-known/oauth-authorization-server';
      status: number;
      resolvedResource: ResourceClass;
    }
  | {
      event: 'oauth.register';
      status: number;
      error: string | null;
      authMethod: AuthMethodClass | null;
      redirectHosts: string[] | null;
    }
  | {
      event: 'oauth.authorize' | 'oauth.approve';
      status: number;
      error: string | null;
      outcome: 'consent_shown' | 'login_required' | 'code_issued' | 'access_denied' | null;
      resourceParamPresent: boolean;
      resolvedResource: ResourceClass;
      redirectHosts: string[] | null;
    }
  | {
      event: 'oauth.token';
      status: number;
      error: string | null;
      grantType: GrantTypeClass;
      authMethod: AuthMethodClass;
      resourceParamPresent: boolean;
      resolvedResource: ResourceClass;
    }
  | {
      event: 'mcp.http';
      endpoint: McpEndpoint;
      httpMethod: 'GET' | 'POST' | 'DELETE' | 'other';
      status: 401 | 405;
      error: 'invalid_token' | 'method_not_allowed';
      authorizationPresent: boolean;
      mcpSessionIdHash: string | null;
    }
  | {
      event: 'mcp.rpc';
      endpoint: McpEndpoint;
      status: number;
      rpcMethod: RpcMethodClass;
      outcome: string;
      toolName?: string;
      protocolVersion?: string;
      sessionTokenPresent?: boolean;
      inputResponsesPresent?: boolean;
      requestStatePresent?: boolean;
      metaPresent: boolean;
      knownMetaKeys: KnownMetaKey[];
      unknownMetaKeyCount: number;
      hostSessionKeyHashes: Partial<Record<HostSessionMetaKey, string>>;
      mcpSessionIdHash: string | null;
      issuedMcpSessionIdHash?: string;
    };

export type ProtocolLogger = (event: ProtocolEvent) => void;

export function consoleProtocolLogger(event: ProtocolEvent) {
  console.log(JSON.stringify({ type: 'scopemcp.protocol_debug', ...event }));
}

/** Resolves the enabled sink, or null when debug logging is off. */
export function resolveProtocolLogger(
  enabled: boolean,
  sink: ProtocolLogger = consoleProtocolLogger,
): ProtocolLogger | null {
  if (!enabled) return null;
  return (event) => {
    try {
      sink(event);
    } catch {
      // Diagnostics must never change a protocol response or print exception contents.
    }
  };
}

export function hashPrefix(raw: string): string {
  return sha256Hex(raw).slice(0, 12);
}

const RPC_METHODS = [
  'server/discover',
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
] as const;

export function classifyRpcMethod(method: unknown): RpcMethodClass {
  if (typeof method !== 'string') return null;
  return RPC_METHODS.find((entry) => entry === method) ?? 'unknown';
}

/**
 * Returns the matching allowlisted protocol version, 'unknown' for any other declared
 * value, or undefined when no version was declared.
 */
export function classifyProtocolVersion(
  declared: unknown,
  supported: readonly string[],
): string | undefined {
  if (declared === undefined) return undefined;
  return supported.find((entry) => entry === declared) ?? 'unknown';
}

export function classifyResource(
  resource: string | null | undefined,
  mcpResource: string,
): ResourceClass {
  if (!resource) return null;
  if (resource === mcpResource) return '/mcp';
  return resource.startsWith(`${mcpResource}/p/`) ? '/mcp/p/:slug' : null;
}

export function classifyGrantType(grant: string | null, supported: readonly string[]) {
  if (grant === null) return null;
  return (supported.find((entry) => entry === grant) ?? 'unknown') as GrantTypeClass;
}

export function classifyAuthMethod(
  value: unknown,
  supported: readonly AuthMethodClass[],
): AuthMethodClass {
  return supported.find((entry) => entry === value) ?? 'unknown';
}

/** Returns unique hostnames of redirect URIs that already passed validation. */
export function redirectHosts(validatedUris: readonly string[]): string[] {
  return [...new Set(validatedUris.map((uri) => new URL(uri).hostname))];
}

export function httpMethodClass(method: string): 'GET' | 'POST' | 'DELETE' | 'other' {
  return method === 'GET' || method === 'POST' || method === 'DELETE' ? method : 'other';
}

export function metaSummary(params: unknown) {
  const meta = isPlainObject(params) && Object.hasOwn(params, '_meta') ? params._meta : undefined;
  if (!isPlainObject(meta)) {
    return {
      metaPresent: meta !== undefined,
      knownMetaKeys: [],
      unknownMetaKeyCount: 0,
      hostSessionKeyHashes: {},
    };
  }
  const knownMetaKeys: KnownMetaKey[] = KNOWN_META_KEYS.filter((key) => Object.hasOwn(meta, key));
  const hostSessionKeyHashes: Partial<Record<HostSessionMetaKey, string>> = {};
  for (const key of HOST_SESSION_META_KEYS) {
    if (!Object.hasOwn(meta, key)) continue;
    const value = meta[key];
    if (typeof value === 'string' && value.length <= 512 && value.trim()) {
      hostSessionKeyHashes[key] = hashPrefix(value);
    }
  }
  return {
    metaPresent: true,
    knownMetaKeys,
    unknownMetaKeyCount: Object.keys(meta).length - knownMetaKeys.length,
    hostSessionKeyHashes,
  };
}

export function mrtrSummary(params: unknown) {
  const object = isPlainObject(params) ? params : {};
  return {
    inputResponsesPresent: Object.hasOwn(object, 'inputResponses'),
    requestStatePresent: Object.hasOwn(object, 'requestState'),
  };
}
