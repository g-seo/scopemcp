import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { browseNotionScope } from './browse.js';
import { manifest } from './manifest.js';

/** Stage 1a skeleton. It denies every call until scope verification and masking exist. */
export const notionAdapter: ScopeAdapter = {
  manifest,

  browseScope: browseNotionScope,

  async executeTool() {
    return { decision: 'DENY', reasonCode: 'NOT_IMPLEMENTED' };
  },
};

export { parseNotionId } from './browse.js';
