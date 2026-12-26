import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('binds to loopback by default', () => {
    expect(loadConfig({})).toMatchObject({ host: '127.0.0.1', port: 3000 });
  });

  it.each(['abc', '-1', '70000', '30.5'])('rejects PORT=%s', (PORT) => {
    expect(() => loadConfig({ PORT })).toThrow(/PORT/);
  });
});

describe('publicBaseUrl', () => {
  it.each(['0.0.0.0', '::', '[::]', undefined])('advertises loopback for HOST=%s', (HOST) => {
    expect(loadConfig({ HOST }).publicBaseUrl).toBe('http://127.0.0.1:3000');
  });

  it.each([
    [{ HOST: '192.168.1.5', PORT: '8080' }, 'http://192.168.1.5:8080'],
    [{ HOST: '2001:db8::1' }, 'http://[2001:db8::1]:3000'],
    [{ PUBLIC_BASE_URL: ' https://scope.example.com/ ' }, 'https://scope.example.com'],
  ])('derives the public origin from %j', (env, expected) => {
    expect(loadConfig(env).publicBaseUrl).toBe(expected);
  });

  it.each([
    'ftp://x',
    'https://x/sub',
    'https://x/?a=1',
    'https://x/#',
    'https://user:pass@x',
    'not a url',
  ])('rejects PUBLIC_BASE_URL=%s', (PUBLIC_BASE_URL) => {
    expect(() => loadConfig({ PUBLIC_BASE_URL })).toThrow(/PUBLIC_BASE_URL/);
  });
});

describe('notionMcpUrl', () => {
  it('leaves the adapter default in place when unset', () => {
    expect(loadConfig({}).notionMcpUrl).toBeUndefined();
  });

  it.each(['https://mcp.notion.com/mcp', 'http://127.0.0.1:9999/mcp', 'http://[::1]:9999/mcp'])(
    'accepts %s',
    (url) => expect(loadConfig({ NOTION_MCP_URL: ` ${url} ` }).notionMcpUrl).toBe(url),
  );

  it.each([
    'http://example.com/mcp',
    'ftp://x',
    'not a url',
    'https://user@x/mcp',
    'https://x/mcp#',
  ])('rejects %s', (NOTION_MCP_URL) =>
    expect(() => loadConfig({ NOTION_MCP_URL })).toThrow(/NOTION_MCP_URL/),
  );
});

describe('approvalTtlMs', () => {
  it('defaults to 15 minutes and accepts an override in seconds', () => {
    expect(loadConfig({}).approvalTtlMs).toBe(900_000);
    expect(loadConfig({ APPROVAL_TTL_SECONDS: '120' }).approvalTtlMs).toBe(120_000);
  });

  it.each(['abc', '59', '86401', '1.5'])(
    'rejects APPROVAL_TTL_SECONDS=%s',
    (APPROVAL_TTL_SECONDS) => {
      expect(() => loadConfig({ APPROVAL_TTL_SECONDS })).toThrow(
        'APPROVAL_TTL_SECONDS must be an integer from 60 to 86400',
      );
    },
  );
});

describe('debugProtocol', () => {
  it('is off by default', () => {
    expect(loadConfig({}).debugProtocol).toBe(false);
  });

  it.each([
    ['1', true],
    ['true', true],
    ['TRUE', true],
    ['True', true],
    ['0', false],
    ['false', false],
    ['FALSE', false],
    ['False', false],
  ])('parses SCOPEMCP_DEBUG_PROTOCOL=%s', (SCOPEMCP_DEBUG_PROTOCOL, expected) => {
    expect(loadConfig({ SCOPEMCP_DEBUG_PROTOCOL }).debugProtocol).toBe(expected);
  });

  it.each(['', ' ', ' true', 'true ', 'yes', 'no', 'on', 'off', '2', '01', 'enabled'])(
    'rejects SCOPEMCP_DEBUG_PROTOCOL=%j',
    (SCOPEMCP_DEBUG_PROTOCOL) => {
      expect(() => loadConfig({ SCOPEMCP_DEBUG_PROTOCOL })).toThrow(
        'SCOPEMCP_DEBUG_PROTOCOL must be one of 1, 0, true or false',
      );
    },
  );
});
