import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamUrl } from '@scopemcp/core';
import { APPROVAL_TTL_MS } from './approvals.js';

/** Personal GCP OAuth 2.0 client for Google Drive (D1). Absent when Google Drive is not set up. */
export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  /** Sent as x-goog-user-project on Drive MCP requests only, for quota and billing. */
  cloudProject?: string;
  /** Overrides the Drive MCP endpoint, for local mock testing. */
  mcpUrl?: string;
}

export interface Config {
  host: string;
  port: number;
  databasePath: string;
  webDist: string;
  publicBaseUrl: string;
  notionMcpUrl?: string;
  setupCode?: string;
  google?: GoogleConfig;
  approvalTtlMs: number;
  debugProtocol: boolean;
}

function parseDebugProtocol(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.toLowerCase();
  if (value === '1' || normalized === 'true') return true;
  if (value === '0' || normalized === 'false') return false;
  throw new Error('SCOPEMCP_DEBUG_PROTOCOL must be one of 1, 0, true or false');
}

/** A GCP project ID (6–30 lowercase letters, digits or hyphens) or a numeric project number. */
const GCP_PROJECT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{0,19})$/;

export function mcpUrlFrom(name: string, value: string | undefined): string | undefined {
  const url = value?.trim();
  if (url === undefined) return undefined;
  try {
    upstreamUrl(url);
  } catch {
    throw new Error(
      `${name} must be an HTTPS URL or an HTTP loopback URL without credentials or a fragment`,
    );
  }
  return url;
}

/**
 * Reads the optional Google Drive OAuth client. A missing or entirely blank pair leaves Google
 * Drive unconfigured. Error messages name the variable but never echo a credential.
 */
export function googleConfig(env: Record<string, string | undefined>): GoogleConfig | undefined {
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  const mcpUrl = mcpUrlFrom('GDRIVE_MCP_URL', env.GDRIVE_MCP_URL);
  const cloudProject = env.GOOGLE_CLOUD_PROJECT;
  if (cloudProject !== undefined && !GCP_PROJECT.test(cloudProject)) {
    throw new Error(
      'GOOGLE_CLOUD_PROJECT must be a Google Cloud project ID or project number without spaces',
    );
  }
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  }
  // Printable ASCII only: the values end up in form bodies and URLs.
  if (!/^[\x21-\x7e]+$/.test(clientId) || !/^[\x20-\x7e]+$/.test(clientSecret)) {
    throw new Error('GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET contains invalid characters');
  }
  return {
    clientId,
    clientSecret,
    ...(cloudProject !== undefined && { cloudProject }),
    ...(mcpUrl !== undefined && { mcpUrl }),
  };
}

export function normalizeAdvertisedHost(host: string): string {
  if (['', '0.0.0.0', '::', '[::]'].includes(host)) return '127.0.0.1';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function publicOrigin(value: string): string {
  const url = URL.parse(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#') ||
    !/^\/*$/.test(url.pathname)
  ) {
    throw new Error(
      'PUBLIC_BASE_URL must be an http(s) origin without credentials, path, query or fragment',
    );
  }
  return url.origin;
}

export function parseSetupCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length < 16 || value.length > 512 || /[^\x21-\x7e]/.test(value)) {
    throw new Error('SETUP_CODE must be 16 to 512 printable ASCII characters without whitespace');
  }
  return value;
}

export function sharedConfig(env: Record<string, string | undefined>) {
  const approvalTtlSeconds = Number(env.APPROVAL_TTL_SECONDS || APPROVAL_TTL_MS / 1000);
  if (
    !Number.isInteger(approvalTtlSeconds) ||
    approvalTtlSeconds < 60 ||
    approvalTtlSeconds > 86400
  ) {
    throw new Error('APPROVAL_TTL_SECONDS must be an integer from 60 to 86400');
  }
  const notionMcpUrl = mcpUrlFrom('NOTION_MCP_URL', env.NOTION_MCP_URL);
  const google = googleConfig(env);
  const debugProtocol = parseDebugProtocol(env.SCOPEMCP_DEBUG_PROTOCOL);
  return {
    notionMcpUrl,
    setupCode: parseSetupCode(env.SETUP_CODE),
    ...(google !== undefined && { google }),
    debugProtocol,
    approvalTtlMs: approvalTtlSeconds * 1000,
  };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer from 1 to 65535, got "${env.PORT}"`);
  }
  const host = env.HOST || '127.0.0.1';
  const publicBaseUrl = env.PUBLIC_BASE_URL?.trim();
  return {
    ...sharedConfig(env),
    host,
    port,
    publicBaseUrl: publicBaseUrl
      ? publicOrigin(publicBaseUrl)
      : `http://${normalizeAdvertisedHost(host)}:${port}`,
    databasePath: resolve(env.DATABASE_PATH || './data/scopemcp.db'),
    webDist: resolve(env.WEB_DIST || fileURLToPath(new URL('../../web/dist', import.meta.url))),
  };
}
