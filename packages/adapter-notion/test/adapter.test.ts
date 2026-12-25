import { notionAdapter } from '@scopemcp/adapter-notion';
import { assertValidManifest } from '@scopemcp/adapter-sdk';
import { describe, expect, it } from 'vitest';
import {
  createNotionWorkspace,
  execute,
  fixtureId,
  scopeRule,
} from './support/notion-workspace.js';

describe('notionAdapter', () => {
  it('has a valid manifest that allows only the three read tools', () => {
    expect(() => assertValidManifest(notionAdapter.manifest)).not.toThrow();
    expect(notionAdapter.manifest.upstreamAllowlist).toEqual([
      { upstreamName: 'notion-fetch', action: 'read' },
      { upstreamName: 'notion-search', action: 'read' },
      { upstreamName: 'notion-query-data-sources', action: 'read' },
    ]);
  });

  it('denies unknown tools, invalid args and missing rules without contacting the upstream', async () => {
    const ws = createNotionWorkspace([]);
    const id = fixtureId(1);
    const rules = [scopeRule(id)];
    const invoke = ws.invoker();
    expect(await execute(invoke, rules, 'unknown', { id })).toHaveProperty(
      'reasonCode',
      'UNKNOWN_TOOL',
    );
    expect(await execute(invoke, rules, 'notion_fetch', { id: 'invalid' })).toHaveProperty(
      'reasonCode',
      'INVALID_ARGS',
    );
    expect(
      await execute(invoke, rules, 'notion_search', { query: 'x'.repeat(501) }),
    ).toHaveProperty('reasonCode', 'INVALID_ARGS');
    expect(await execute(invoke, [], 'notion_fetch', { id })).toHaveProperty(
      'reasonCode',
      'NO_SCOPE',
    );
    expect(ws.calls).toHaveLength(0);
  });
});
