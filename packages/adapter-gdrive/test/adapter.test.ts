import { gdriveAdapter, parseDriveId, validRules } from '@scopemcp/adapter-gdrive';
import { assertValidManifest } from '@scopemcp/adapter-sdk';
import { describe, expect, it } from 'vitest';
import {
  createDriveWorkspace,
  driveTree,
  execute,
  ID,
  scopeRule,
} from './support/drive-workspace.js';

describe('gdriveAdapter manifest', () => {
  const { manifest } = gdriveAdapter;

  it('passes assertValidManifest with the frozen identity, auth and selector schema', () => {
    expect(() => assertValidManifest(manifest)).not.toThrow();
    expect(manifest.id).toBe('gdrive');
    expect(manifest.upstreamEndpoint).toBe('https://drivemcp.googleapis.com/mcp/v1');
    expect(manifest.authSpec).toEqual({
      kind: 'oauth2_gcp',
      scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid'],
    });
    expect(manifest.selectorSchema).toEqual({
      type: 'object',
      properties: {
        resourceId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
        resourceType: { enum: ['file', 'folder'] },
        includeDescendants: { type: 'boolean' },
      },
      required: ['resourceId', 'resourceType', 'includeDescendants'],
      additionalProperties: false,
    });
  });

  it('allows only the three read upstream tools and exposes two read tools', () => {
    expect(manifest.upstreamAllowlist).toEqual([
      { upstreamName: 'get_file_metadata', action: 'read' },
      { upstreamName: 'read_file_content', action: 'read' },
      { upstreamName: 'search_files', action: 'read' },
    ]);
    expect(
      manifest.exposedTools.map(({ name, action, requiredUpstreamTools }) => ({
        name,
        action,
        requiredUpstreamTools,
      })),
    ).toEqual([
      {
        name: 'gdrive_search',
        action: 'read',
        requiredUpstreamTools: ['search_files', 'get_file_metadata'],
      },
      {
        name: 'gdrive_read',
        action: 'read',
        requiredUpstreamTools: ['get_file_metadata', 'read_file_content'],
      },
    ]);
    for (const tool of manifest.exposedTools) {
      expect(Object.keys(tool.inputSchema.properties as object)).toHaveLength(1);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(JSON.stringify(tool.inputSchema)).not.toContain('includeComments');
    }
  });
});

describe('gdriveAdapter argument and rule checks', () => {
  const rules = [scopeRule(ID.allowed)];

  it.each([
    ['unknown', { id: ID.doc }, 'UNKNOWN_TOOL'],
    ['gdrive_list_recent_files', {}, 'UNKNOWN_TOOL'],
    ['toString', { id: ID.doc }, 'UNKNOWN_TOOL'],
    ['gdrive_read', { id: ID.doc, includeComments: true }, 'INVALID_ARGS'],
    ['gdrive_read', { includeComments: false }, 'INVALID_ARGS'],
    ['gdrive_read', { fileId: ID.doc }, 'INVALID_ARGS'],
    ['gdrive_read', { id: 'not a drive id!' }, 'INVALID_ARGS'],
    ['gdrive_read', { id: 'root' }, 'INVALID_ARGS'],
    ['gdrive_read', { id: 'https://drive.google.com/drive/my-drive' }, 'INVALID_ARGS'],
    ['gdrive_read', { id: `https://evil.example/file/d/${ID.doc}` }, 'INVALID_ARGS'],
    ['gdrive_read', { id: 'x'.repeat(2049) }, 'INVALID_ARGS'],
    ['gdrive_read', { id: 42 }, 'INVALID_ARGS'],
    ['gdrive_search', { query: ' ' }, 'INVALID_ARGS'],
    ['gdrive_search', { query: 'x'.repeat(501) }, 'INVALID_ARGS'],
    ['gdrive_search', { query: 'plan', pageToken: 'x' }, 'INVALID_ARGS'],
  ])('denies %s %j with %s without contacting the upstream', async (tool, args, reason) => {
    const ws = createDriveWorkspace(driveTree());
    const outcome = await execute(ws.invoker(), rules, tool, args);
    expect(outcome).toEqual({ decision: 'DENY', reasonCode: reason, targetId: undefined });
    expect(ws.calls).toHaveLength(0);
  });

  it('denies without read permission and without valid gdrive rules', async () => {
    const ws = createDriveWorkspace(driveTree());
    const invoker = ws.invoker();
    expect(await execute(invoker, rules, 'gdrive_read', { id: ID.doc }, [])).toHaveProperty(
      'reasonCode',
      'ACTION_NOT_ALLOWED',
    );
    const notion = { ...scopeRule(ID.allowed), adapterId: 'notion' };
    const writeOnly = { ...scopeRule(ID.allowed), actions: ['write' as const] };
    const root = scopeRule('root');
    const extra = {
      ...scopeRule(ID.allowed),
      selector: { ...scopeRule(ID.allowed).selector, x: 1 },
    };
    const badType = scopeRule(ID.allowed, true, 'page' as 'folder');
    const badFlag = {
      ...scopeRule(ID.allowed),
      selector: { resourceId: ID.allowed, resourceType: 'folder', includeDescendants: 'yes' },
    };
    const badId = scopeRule('bad id');
    const container = { ...scopeRule(ID.allowed), selectorType: 'container' };
    for (const rule of [notion, writeOnly, root, extra, badType, badFlag, badId, container]) {
      expect(validRules([rule])).toEqual([]);
      expect(await execute(invoker, [rule], 'gdrive_read', { id: ID.doc })).toHaveProperty(
        'reasonCode',
        'NO_SCOPE',
      );
      expect(await execute(invoker, [rule], 'gdrive_search', { query: 'plan' })).toHaveProperty(
        'reasonCode',
        'NO_SCOPE',
      );
    }
    expect(ws.calls).toHaveLength(0);
  });

  it('keeps valid rules with exact, case-sensitive IDs', () => {
    expect(validRules([scopeRule('Abc_-9'), scopeRule('abc_-9', false, 'file')])).toEqual([
      { id: 'rule-Abc_-9', resourceId: 'Abc_-9', resourceType: 'folder', includeDescendants: true },
      { id: 'rule-abc_-9', resourceId: 'abc_-9', resourceType: 'file', includeDescendants: false },
    ]);
  });
});

describe('parseDriveId', () => {
  const id = '1AbC-dEf_GhI';
  it.each([
    [id, id],
    [` ${id} `, id],
    [id.toLowerCase(), id.toLowerCase()],
    [`https://drive.google.com/drive/folders/${id}`, id],
    [`https://drive.google.com/drive/folders/${id}?usp=sharing`, id],
    [`https://drive.google.com/drive/u/1/folders/${id}`, id],
    [`https://drive.google.com/file/d/${id}/view?usp=drive_link`, id],
    [`https://drive.google.com/file/d/${id}`, id],
    [`https://drive.google.com/open?id=${id}`, id],
    [`https://docs.google.com/open?id=${id}`, id],
    [`https://docs.google.com/document/d/${id}/edit`, id],
    [`https://docs.google.com/document/u/0/d/${id}/edit#heading=h.1`, id],
    [`https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`, id],
    [`https://docs.google.com/presentation/d/${id}/edit`, id],
    [`HTTPS://DRIVE.GOOGLE.COM/file/d/${id}/view`, id],
    ['https://drive.google.com/drive/my-drive', 'root'],
    ['https://drive.google.com/drive/u/0/my-drive', 'root'],
    ['root', 'root'],
  ])('parses %s', (input, expected) => {
    expect(parseDriveId(input)).toBe(expected);
  });

  it.each([
    '',
    'has space',
    'a'.repeat(129),
    `http://drive.google.com/file/d/${id}`,
    `https://evil.example/file/d/${id}`,
    `https://drive.google.com.evil.example/file/d/${id}`,
    `https://user:pass@drive.google.com/file/d/${id}`,
    `https://drive.google.com:8443/file/d/${id}`,
    `https://drive.google.com/open?id=${id}&id=other`,
    `https://drive.google.com/file/d/${id}/view?id=other`,
    'https://drive.google.com/open',
    'https://drive.google.com/drive/shared-with-me',
    `https://drive.google.com/drive/folders/${id}/extra`,
    `https://docs.google.com/forms/d/${id}/edit`,
    `https://docs.google.com/document/d/e/${id}/pub`,
    `https://sheets.google.com/d/${id}`,
    `https://drive.google.com/file/d/${id}%21/view`,
  ])('rejects %s', (input) => {
    expect(parseDriveId(input)).toBeNull();
  });
});
