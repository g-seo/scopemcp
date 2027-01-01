import type { ScopeAdapter } from '@scopemcp/adapter-sdk';
import { browseDriveScope, searchDriveScope } from './browse.js';
import { manifest } from './manifest.js';
import { executeDriveTool } from './tools.js';

export const gdriveAdapter = {
  manifest,
  browseScope: browseDriveScope,
  searchScope: searchDriveScope,
  executeTool: executeDriveTool,
} satisfies ScopeAdapter;

export { DRIVE_ID_PATTERN, driveUrl, isDriveId, parseDriveId } from './drive-format.js';
export { MASK, maskDriveText } from './masking.js';
export { MAX_DEPTH, MAX_HOPS, validRules, verifyMembership } from './membership.js';
export { escapeDriveLiteral } from './tools.js';
