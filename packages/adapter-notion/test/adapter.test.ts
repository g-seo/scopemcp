import { notionAdapter } from '@scopemcp/adapter-notion';
import { assertValidManifest } from '@scopemcp/adapter-sdk';
import { describe, expect, it } from 'vitest';

describe('notionAdapter', () => {
  it('has a valid manifest that allows only the three read tools', () => {
    expect(() => assertValidManifest(notionAdapter.manifest)).not.toThrow();
    expect(notionAdapter.manifest.upstreamAllowlist).toEqual([
      { upstreamName: 'notion-fetch', action: 'read' },
      { upstreamName: 'notion-search', action: 'read' },
      { upstreamName: 'notion-query-data-sources', action: 'read' },
    ]);
  });

  it('denies calls without contacting the upstream while it is a skeleton', async () => {
    let upstreamCalls = 0;
    const outcome = await notionAdapter.executeTool({
      toolName: 'notion_fetch',
      args: { id: 'any' },
      rules: [],
      allowedActions: ['read'],
      upstream: {
        invoke: async () => {
          upstreamCalls += 1;
        },
      },
      sessionCaps: { has: async () => false, grant: async () => {} },
    });
    expect(outcome.decision).toBe('DENY');
    expect(upstreamCalls).toBe(0);
  });
});
