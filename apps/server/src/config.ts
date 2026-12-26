import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamUrl } from '@scopemcp/core';
import { APPROVAL_TTL_MS } from './approvals.js';

export interface Config {
  host: string;
  port: number;
  databasePath: string;
  webDist: string;
  publicBaseUrl: string;
  notionMcpUrl?: string;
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

export function normalizeAdvertisedHost(host: string): string {
  if (['', '0.0.0.0', '::', '[::]'].includes(host)) return '127.0.0.1';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function publicOrigin(value: string): string {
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer from 1 to 65535, got "${env.PORT}"`);
  }
  const approvalTtlSeconds = Number(env.APPROVAL_TTL_SECONDS || APPROVAL_TTL_MS / 1000);
  if (
    !Number.isInteger(approvalTtlSeconds) ||
    approvalTtlSeconds < 60 ||
    approvalTtlSeconds > 86400
  ) {
    throw new Error('APPROVAL_TTL_SECONDS must be an integer from 60 to 86400');
  }
  const host = env.HOST || '127.0.0.1';
  const publicBaseUrl = env.PUBLIC_BASE_URL?.trim();
  const notionMcpUrl = env.NOTION_MCP_URL?.trim();
  if (notionMcpUrl !== undefined) {
    try {
      upstreamUrl(notionMcpUrl);
    } catch {
      throw new Error(
        'NOTION_MCP_URL must be an HTTPS URL or an HTTP loopback URL without credentials or a fragment',
      );
    }
  }
  const debugProtocol = parseDebugProtocol(env.SCOPEMCP_DEBUG_PROTOCOL);
  return {
    notionMcpUrl,
    debugProtocol,
    approvalTtlMs: approvalTtlSeconds * 1000,
    host,
    port,
    publicBaseUrl: publicBaseUrl
      ? publicOrigin(publicBaseUrl)
      : `http://${normalizeAdvertisedHost(host)}:${port}`,
    databasePath: resolve(env.DATABASE_PATH || './data/scopemcp.db'),
    webDist: resolve(env.WEB_DIST || fileURLToPath(new URL('../../web/dist', import.meta.url))),
  };
}
