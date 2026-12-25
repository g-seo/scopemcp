import type { ActionType, AdapterManifest } from './types.js';

export class InvalidManifestError extends Error {
  constructor(adapterId: string, problem: string) {
    super(`Invalid manifest for adapter "${adapterId}": ${problem}`);
    this.name = 'InvalidManifestError';
  }
}

/** Rejects a manifest that would weaken the tool allowlist or the read/write separation. */
export function assertValidManifest(manifest: AdapterManifest): void {
  const fail = (problem: string): never => {
    throw new InvalidManifestError(manifest.id, problem);
  };

  if (!/^[a-z][a-z0-9]*$/.test(manifest.id)) {
    fail('id must be lowercase alphanumeric and start with a letter');
  }
  if (!URL.canParse(manifest.upstreamEndpoint) || !manifest.upstreamEndpoint.startsWith('https:')) {
    fail('upstreamEndpoint must be an https URL');
  }

  const upstreamActions = new Map<string, ActionType>();
  for (const { upstreamName, action } of manifest.upstreamAllowlist) {
    if (upstreamActions.has(upstreamName)) fail(`duplicate upstream tool "${upstreamName}"`);
    upstreamActions.set(upstreamName, action);
  }

  const exposedNames = new Set<string>();
  for (const tool of manifest.exposedTools) {
    if (!tool.name.startsWith(`${manifest.id}_`)) {
      fail(`tool "${tool.name}" must start with "${manifest.id}_"`);
    }
    if (exposedNames.has(tool.name)) fail(`duplicate tool "${tool.name}"`);
    exposedNames.add(tool.name);

    for (const required of tool.requiredUpstreamTools) {
      const upstreamAction = upstreamActions.get(required);
      if (!upstreamAction) {
        fail(`tool "${tool.name}" requires "${required}", which is not in upstreamAllowlist`);
      }
      if (tool.action === 'read' && upstreamAction === 'write') {
        fail(`read tool "${tool.name}" requires write tool "${required}"`);
      }
    }
  }
}
