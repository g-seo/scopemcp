import { type AdapterManifest, assertValidManifest } from '@scopemcp/adapter-sdk';
import { describe, expect, it } from 'vitest';

function manifest(overrides: Partial<AdapterManifest> = {}): AdapterManifest {
  return {
    id: 'demo',
    displayName: 'Demo',
    upstreamEndpoint: 'https://mcp.example.com/mcp',
    authSpec: { kind: 'oauth21_dcr', scopes: [] },
    selectorSchema: { type: 'object' },
    exposedTools: [
      {
        name: 'demo_fetch',
        description: 'Fetch',
        action: 'read',
        inputSchema: { type: 'object' },
        requiredUpstreamTools: ['demo-fetch'],
      },
    ],
    upstreamAllowlist: [{ upstreamName: 'demo-fetch', action: 'read' }],
    ...overrides,
  };
}

const [fetchTool] = manifest().exposedTools as [AdapterManifest['exposedTools'][number]];

describe('assertValidManifest', () => {
  it('accepts a consistent manifest', () => {
    expect(() => assertValidManifest(manifest())).not.toThrow();
  });

  it.each<[string, Partial<AdapterManifest>, RegExp]>([
    ['a malformed id', { id: 'Demo_1' }, /lowercase alphanumeric/],
    ['a plain http endpoint', { upstreamEndpoint: 'http://mcp.example.com' }, /https URL/],
    [
      'a tool outside the namespace',
      { exposedTools: [{ ...fetchTool, name: 'fetch' }] },
      /must start with/,
    ],
    ['duplicate tools', { exposedTools: [fetchTool, fetchTool] }, /duplicate tool/],
    [
      'a tool that needs an unlisted upstream tool',
      { upstreamAllowlist: [] },
      /not in upstreamAllowlist/,
    ],
    [
      'a read tool that needs an upstream write tool',
      { upstreamAllowlist: [{ upstreamName: 'demo-fetch', action: 'write' }] },
      /requires write tool/,
    ],
  ])('rejects %s', (_case, overrides, message) => {
    expect(() => assertValidManifest(manifest(overrides))).toThrow(message);
  });
});
