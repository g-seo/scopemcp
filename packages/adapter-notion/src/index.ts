import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { browseNotionScope } from './browse.js';
import { manifest } from './manifest.js';
import { executeNotionTool } from './tools.js';

export const notionAdapter: ScopeAdapter = {
  manifest,
  browseScope: browseNotionScope,
  executeTool: executeNotionTool,
};

export { maskPageBody, maskText } from './masking.js';
export { verifyMembership } from './membership.js';
export { parseNotionId } from './notion-format.js';
