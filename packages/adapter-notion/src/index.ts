import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { browseNotionScope, searchNotionScope } from './browse.js';
import { manifest } from './manifest.js';
import { executeNotionTool } from './tools.js';

export const notionAdapter = {
  manifest,
  browseScope: browseNotionScope,
  searchScope: searchNotionScope,
  executeTool: executeNotionTool,
} satisfies ScopeAdapter;

export { maskPageBody, maskText } from './masking.js';
export { verifyMembership } from './membership.js';
export { parseNotionId } from './notion-format.js';
