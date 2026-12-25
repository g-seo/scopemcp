import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { AdapterRegistry } from '@scopemcp/core';
import { describe, expect, it } from 'vitest';

function adapter(id: string): ScopeAdapter {
  return {
    manifest: {
      id,
      displayName: id,
      upstreamEndpoint: 'https://mcp.example.com/mcp',
      authSpec: { kind: 'oauth21_dcr', scopes: [] },
      selectorSchema: {},
      exposedTools: [],
      upstreamAllowlist: [],
    },
    browseScope: () => Promise.reject(new Error('unused')),
    executeTool: () => Promise.reject(new Error('unused')),
  };
}

describe('AdapterRegistry', () => {
  it('returns registered adapters by id', () => {
    const demo = adapter('demo');
    const registry = new AdapterRegistry([demo]);
    expect(registry.get('demo')).toBe(demo);
    expect(registry.get('other')).toBeUndefined();
    expect(registry.ids()).toEqual(['demo']);
  });

  it('rejects duplicate and invalid adapters', () => {
    expect(() => new AdapterRegistry([adapter('demo'), adapter('demo')])).toThrow(/already/);
    expect(() => new AdapterRegistry([adapter('Bad Id')])).toThrow(/Invalid manifest/);
  });
});
