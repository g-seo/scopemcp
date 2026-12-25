import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { manifest } from './manifest.js';

/** Stage 1a skeleton. It denies every call until scope verification and masking exist. */
export const notionAdapter: ScopeAdapter = {
  manifest,

  async browseScope() {
    throw new Error('notion browseScope is not implemented');
  },

  async executeTool() {
    return { decision: 'DENY', reasonCode: 'NOT_IMPLEMENTED' };
  },
};
