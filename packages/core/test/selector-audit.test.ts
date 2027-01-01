import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AdapterToolOutcome, ScopeAdapter, ScopeRule } from '@scopemcp/adapter-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notionAdapter } from '../../adapter-notion/src/index.js';
import { openDatabase } from '../src/db/node.js';
import {
  ACCESS_DENIED_OR_NOT_FOUND,
  collectCrossServiceGrants,
  foreignServices,
  loadVaultKeyring,
  MASKED,
  maskCrossServiceText,
  runAdapterTool,
  SessionTokenSigner,
  schema,
  TokenVault,
  UpstreamTransport,
  validateSelector,
  writeAuditLog,
} from '../src/index.js';
import { startMockGoogleUpstream } from './support/mock-google-upstream.js';

const hashOf = (adapterId: string, value: string) =>
  `${adapterId}:sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;

const encodedJsonIds = [
  '{ "sub": "test-user" }',
  '{\n  "sub": "123"\n}',
  '{\t"alg":"RS256"}',
  ' {"sub":"1"}',
  '\r\n{"a":1}',
  '[{"a":1}]',
  '\uFEFF{"a":1}',
].map((value) => Buffer.from(value).toString('base64url'));
const ordinaryDriveIds = ['eyAbCdEfGhIjKlMnOp', 'ewNoRmAlDrIvEiD123', 'ewoAbCdEfGhIjKlMn'];

const DRIVE_SELECTOR = {
  type: 'object',
  properties: {
    resourceId: {
      type: 'string',
      pattern: '^[A-Za-z0-9_-]+$',
      minLength: 10,
      maxLength: 128,
    },
    resourceType: { enum: ['folder', 'file', 'shared_drive'] },
    includeDescendants: { type: 'boolean' },
  },
  required: ['resourceId', 'resourceType', 'includeDescendants'],
  additionalProperties: false,
};

describe('validateSelector string constraints', () => {
  const select = (resourceId: unknown) =>
    validateSelector(DRIVE_SELECTOR, {
      resourceId,
      resourceType: 'folder',
      includeDescendants: true,
    });

  it('accepts mixed-case Drive IDs within the bounds', () => {
    for (const id of [
      '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      '0AbCdEfGhIjKlUk9PVA',
      '1a_B-c2D3e',
      'x'.repeat(128),
    ]) {
      expect(select(id), id).toBe(true);
    }
  });

  it('rejects malformed IDs, out-of-bound lengths and incompatible types', () => {
    for (const id of [
      'root',
      'x'.repeat(9),
      'x'.repeat(129),
      '1AbCdEfGh IjKl',
      '1AbCdEfGh/IjKl',
      '1AbCdEf%2FGhIjKl',
      '1AbCdEfGhIjKl\n',
      '../../etc/passwd',
      '',
      12345678901,
      null,
      ['1AbCdEfGhIjKl'],
      { id: '1AbCdEfGhIjKl' },
    ]) {
      expect(select(id), JSON.stringify(id)).toBe(false);
    }
  });

  it('counts Unicode code points and preserves case in patterns', () => {
    const schema = (property: Record<string, unknown>) => ({
      type: 'object',
      properties: { value: property },
    });
    expect(validateSelector(schema({ maxLength: 2 }), { value: '😀😀' })).toBe(true);
    expect(validateSelector(schema({ maxLength: 2 }), { value: '😀😀😀' })).toBe(false);
    expect(validateSelector(schema({ minLength: 2 }), { value: '😀' })).toBe(false);
    expect(validateSelector(schema({ pattern: '^[A-Z]+$' }), { value: 'ABC' })).toBe(true);
    expect(validateSelector(schema({ pattern: '^[A-Z]+$' }), { value: 'abc' })).toBe(false);
    expect(validateSelector(schema({ pattern: '^[A-Z]+$' }), { value: 1 })).toBe(false);
    expect(validateSelector(schema({ minLength: 0, maxLength: 0 }), { value: '' })).toBe(true);
  });

  it('rejects invalid patterns and bounds even when the property is absent', () => {
    const schema = (property: Record<string, unknown>) => ({
      type: 'object',
      properties: { value: property },
    });
    for (const property of [
      { pattern: '[' },
      { pattern: '(?<' },
      { pattern: 42 },
      { minLength: -1 },
      { minLength: 1.5 },
      { maxLength: '3' },
      { minLength: 3, maxLength: 2 },
      { type: 'boolean', pattern: '^x$' },
      { type: 'boolean', minLength: 1 },
      { maxLength: Number.POSITIVE_INFINITY },
      { pattern: '^x$', unknownKeyword: true },
    ]) {
      expect(validateSelector(schema(property), {}), JSON.stringify(property)).toBe(false);
      expect(validateSelector(schema(property), { value: 'x' }), JSON.stringify(property)).toBe(
        false,
      );
    }
  });

  it('leaves Notion selectors unchanged', () => {
    const schema = notionAdapter.manifest.selectorSchema;
    const valid = {
      resourceId: '1f2e3d4c-5b6a-4789-8abc-def012345678',
      resourceType: 'page',
      includeDescendants: true,
    };
    expect(validateSelector(schema, valid)).toBe(true);
    expect(validateSelector(schema, { ...valid, resourceId: '1AbCdEfGhIjKlMnOp' })).toBe(false);
    expect(validateSelector(schema, { ...valid, extra: 1 })).toBe(false);
    expect(validateSelector(schema, { ...valid, resourceType: 'file' })).toBe(false);
  });
});

describe('writeAuditLog target IDs', () => {
  let db: ReturnType<typeof openDatabase>;
  beforeEach(() => {
    db = openDatabase(':memory:');
  });
  afterEach(() => db.$client.close());

  type Decision = 'ALLOW' | 'DENY' | 'PENDING' | 'APPROVED' | 'REVOKED';
  function write(
    targetId: string | null | undefined,
    decision: Decision,
    targetIdVerified?: boolean,
    adapterId = 'gdrive',
  ) {
    writeAuditLog(db, {
      ts: 1,
      userId: 'u1',
      sessionId: null,
      adapterId,
      tool: 'gdrive_read',
      action: 'read',
      targetId,
      decision,
      reasonCode: 'OK',
      latencyMs: 1,
      ...(targetIdVerified !== undefined && { targetIdVerified }),
    });
    const rows = db.select().from(schema.auditLogs).all();
    return rows.at(-1);
  }
  const decisions: Decision[] = ['ALLOW', 'DENY', 'PENDING', 'APPROVED', 'REVOKED'];

  it('keeps null targets and UUIDs verbatim for every decision', () => {
    const uuid = randomUUID();
    for (const decision of decisions) {
      expect(write(null, decision)?.targetId).toBeNull();
      expect(write(undefined, decision, true)?.targetId).toBeNull();
      expect(write(uuid, decision)?.targetId).toBe(uuid);
      expect(write(uuid.toUpperCase(), decision, false, 'notion')?.targetId).toBe(
        uuid.toUpperCase(),
      );
    }
  });

  it('stores verified mixed-case Drive IDs verbatim only for ALLOW and REVOKED', () => {
    for (const id of [
      '1AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
      '0BwwA4oUTeiV1TGRPeTVjaWRDY1E',
      '0AbCdEfGhIjKlUk9PVA',
      '1a_B-c2D3e',
      '1AllowedAbCdEfGhIjKlMnOpQrStU',
      'abcdefghij',
      // Not JWTs: no dots, and not base64url-encoded JSON.
      'eyJanuary1',
      'eyJ0123456789abcdefXYZ',
      ...ordinaryDriveIds,
    ]) {
      expect(write(id, 'ALLOW', true)?.targetId).toBe(id);
      expect(write(id, 'REVOKED', true)?.targetId).toBe(id);
      expect(write(id, 'ALLOW')?.targetId).toBe(hashOf('gdrive', id));
      expect(write(id, 'ALLOW', false)?.targetId).toBe(hashOf('gdrive', id));
      expect(write(id, 'REVOKED')?.targetId).toBe(hashOf('gdrive', id));
      for (const decision of ['DENY', 'PENDING', 'APPROVED'] as const) {
        expect(write(id, decision, true)?.targetId).toBe(hashOf('gdrive', id));
      }
    }
  });

  it('never stores titles, root or token formats verbatim, and hashes unverified bearers', () => {
    const keyring = loadVaultKeyring({ databasePath: ':memory:' });
    const header = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url');
    const payload = Buffer.from('{"sub":"123"}').toString('base64url');
    expect(encodedJsonIds[0]).toBe('eyAic3ViIjogInRlc3QtdXNlciIgfQ');
    const secrets = [
      'Payroll',
      'root',
      'ROOT',
      new SessionTokenSigner(keyring).sign('u1', randomUUID()),
      randomBytes(32).toString('hex'),
      `smcp_at_${randomBytes(32).toString('base64url')}`,
      `smcp_rt_${randomBytes(32).toString('base64url')}`,
      `smcp_cs_${randomBytes(32).toString('base64url')}`,
      `ya29.${randomBytes(48).toString('base64url')}`,
      `ya29${randomBytes(16).toString('hex')}`,
      `1//${randomBytes(40).toString('base64url')}`,
      `${header}.${payload}.${randomBytes(64).toString('base64url')}`,
      `${header}.${payload}.`,
      // A single base64url-encoded JSON segment (a JWT header or claims set without dots).
      header,
      payload,
      ...encodedJsonIds,
      'Q3 Payroll Summary',
    ];
    for (const secret of secrets) {
      for (const decision of decisions) {
        for (const verified of [true, false]) {
          expect(write(secret, decision, verified)?.targetId, secret).toBe(
            hashOf('gdrive', secret),
          );
        }
      }
    }
    // Random bearer tokens have no recognizable format, so only verification keeps them out:
    // every unverified, DENY, PENDING or APPROVED entry is hashed. runAdapterTool verifies only
    // IDs that the upstream returned (see the upstream evidence tests below).
    const bearers: string[] = [];
    for (let bytes = 7; bytes <= 64; bytes++)
      bearers.push(randomBytes(bytes).toString('base64url'));
    expect(bearers.some((token) => token.length === 16 || token.length === 54)).toBe(true);
    for (const bearer of bearers) {
      for (const decision of decisions) {
        expect(write(bearer, decision, false)?.targetId, bearer).toBe(hashOf('gdrive', bearer));
      }
      for (const decision of ['DENY', 'PENDING', 'APPROVED'] as const) {
        expect(write(bearer, decision, true)?.targetId, bearer).toBe(hashOf('gdrive', bearer));
      }
    }
    secrets.push(...bearers);
    expect(write('Payroll', 'DENY', false, 'notion')?.targetId).toBe(hashOf('notion', 'Payroll'));
    const serialized = JSON.stringify(db.select().from(schema.auditLogs).all());
    for (const secret of secrets) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('Payroll');
    expect(serialized).not.toContain('targetIdVerified');
    for (const row of db.select().from(schema.auditLogs).all()) {
      expect(
        row.targetId === null ||
          /^(?:[a-z]+:sha256:[0-9a-f]{16}|[A-Za-z0-9_-]+)$/.test(row.targetId),
      ).toBe(true);
    }
  });
});

const NOTION_ALLOWED = '1f2e3d4c-5b6a-4789-8abc-def012345678';
const NOTION_ALLOWED_COMPACT = NOTION_ALLOWED.replace(/-/g, '');
const NOTION_DENIED = '9a8b7c6d5e4f40312a1b2c3d4e5f6a7b';
const NOTION_CHILD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const DRIVE_ALLOWED = '1AllowedAbCdEfGhIjKlMnOpQrStUvWxy';
const DRIVE_DENIED = '1DeniedAbCdEfGhIjKlMnOpQrStUvWxYz';
const DRIVE_WRITE_ONLY = '1WriteOnlyAbCdEfGhIjKlMnOpQrS';
const DRIVE_FOREIGN = '1ForeignAbCdEfGhIjKlMnOpQrStU';

function syntheticAdapter(id: string, tool: string) {
  const calls: { rules: ScopeRule[] }[] = [];
  const adapter: ScopeAdapter & {
    calls: typeof calls;
    outcome: () => AdapterToolOutcome | Promise<AdapterToolOutcome>;
  } = {
    calls,
    outcome: () => ({ decision: 'ALLOW', reasonCode: 'OK', sanitizedPayload: 'ok' }),
    manifest: {
      id,
      displayName: id,
      upstreamEndpoint: `https://${id}.example.com/mcp`,
      authSpec: { kind: 'oauth21_dcr', scopes: [] },
      selectorSchema: { type: 'object' },
      exposedTools: [
        {
          name: tool,
          description: tool,
          action: 'read',
          inputSchema: { type: 'object' },
          requiredUpstreamTools: [],
        },
      ],
      upstreamAllowlist: [],
    },
    browseScope: async () => {
      throw new Error('unused');
    },
    async executeTool({ rules }) {
      calls.push({ rules });
      return adapter.outcome();
    },
  };
  return adapter;
}

describe('runAdapterTool cross-service masking and audit', () => {
  let db: ReturnType<typeof openDatabase>;
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  const notion = syntheticAdapter('notion', 'notion_fetch');
  const gdrive = syntheticAdapter('gdrive', 'gdrive_read');
  const wiki = syntheticAdapter('wiki', 'wiki_read');

  const rule = (
    adapterId: string,
    resourceId: string,
    overrides: Partial<ScopeRule> = {},
  ): ScopeRule => ({
    id: randomUUID(),
    sessionId,
    adapterId,
    selectorType: 'hierarchy',
    selector: { resourceId, resourceType: 'folder', includeDescendants: true },
    actions: ['read'],
    displayLabel: 'label',
    ...overrides,
  });
  const sessionRules: ScopeRule[] = [
    rule('notion', NOTION_ALLOWED),
    rule('gdrive', DRIVE_ALLOWED),
    rule('wiki', 'wiki-space'),
    // Labels, write-only rules and other sessions never grant cross-service references.
    rule('gdrive', '1LabelOnlyAbCdEfGhIjKlMnOpQr', { displayLabel: DRIVE_DENIED }),
    rule('notion', NOTION_ALLOWED, { displayLabel: NOTION_DENIED }),
    rule('gdrive', DRIVE_WRITE_ONLY, { actions: ['write'] }),
    rule('gdrive', DRIVE_FOREIGN, { sessionId: otherSessionId }),
    rule('gdrive', 'root'),
  ];

  beforeEach(() => {
    db = openDatabase(':memory:');
    db.insert(schema.users)
      .values(
        ['u1', 'u2'].map((id) => ({
          id,
          email: `${id}@example.com`,
          passwordHash: 'test',
          createdAt: 1,
        })),
      )
      .run();
    for (const adapter of [notion, gdrive, wiki]) {
      adapter.calls.length = 0;
      adapter.outcome = () => ({ decision: 'ALLOW', reasonCode: 'OK', sanitizedPayload: 'ok' });
    }
  });
  afterEach(() => db.$client.close());

  const transport = {
    callTool: async () => {
      throw new Error('unused');
    },
  };
  const sessionCaps = { has: async () => false, grant: async () => {} };
  async function run(
    adapter: ReturnType<typeof syntheticAdapter>,
    payload: unknown,
    options: { sessionRules?: ScopeRule[] | null; userId?: string; targetId?: string } = {},
  ) {
    adapter.outcome = () => ({
      decision: 'ALLOW',
      reasonCode: 'OK',
      sanitizedPayload: payload,
      targetId: options.targetId,
    });
    const result = await runAdapterTool({
      db,
      now: () => 1,
      adapter,
      toolName: adapter.manifest.exposedTools[0]?.name ?? '',
      args: {},
      userId: options.userId ?? 'u1',
      sessionId,
      rules: sessionRules,
      ...(options.sessionRules !== null && { sessionRules: options.sessionRules ?? sessionRules }),
      transport,
      sessionCaps,
    });
    return { result, text: result.content[0]?.text ?? '' };
  }

  it('passes only the adapter’s own same-session rules to the adapter', async () => {
    await run(notion, 'ok');
    await run(gdrive, 'ok');
    expect(notion.calls[0]?.rules.map(({ adapterId, sessionId: id }) => [adapterId, id])).toEqual(
      Array(2).fill(['notion', sessionId]),
    );
    expect(
      gdrive.calls[0]?.rules.every((r) => r.adapterId === 'gdrive' && r.sessionId === sessionId),
    ).toBe(true);
    expect(gdrive.calls[0]?.rules.map((r) => r.selector.resourceId)).not.toContain(DRIVE_FOREIGN);
  });

  it('masks Drive path URLs that also carry a query or fragment id', async () => {
    const a = DRIVE_ALLOWED;
    const b = DRIVE_DENIED;
    const file = `https://drive.google.com/file/d/${a}/view`;
    const services = foreignServices('notion');
    const grants = collectCrossServiceGrants(sessionRules, sessionId);
    for (const url of [
      `${file}?id=${b}`,
      `${file}#id=${b}`,
      `${file}?usp=sharing&id=${b}`,
      `${file}?id=${a}`,
      `${file}?%69d=${b}`,
      `${file}?x=1&amp;id=${b}`,
      `https://docs.google.com/document/d/${a}/edit?id=${b}`,
      `https://docs.google.com/spreadsheets/d/${a}/edit#id=${b}`,
      `https://docs.google.com/presentation/d/${a}/edit?id=${b}`,
      `https://drive.google.com/drive/folders/${a}?id=${b}`,
      `https://drive.google.com/drive/folders/${a}#id=${b}`,
      `https://drive.google.com/drive/u/0/folders/${a}?id=${b}`,
      `https://drive.google.com/open?id=${a}#id=${b}`,
      `https://drive.google.com/uc?id=${a}#id&id=${b}`,
      `https://drive.google.com/download?id=${a}&x=%26id%3D${b}`,
    ]) {
      for (const link of [
        url,
        `[Ambiguous label](${url})`,
        `<a href="${url}">Ambiguous label</a>`,
      ]) {
        const text = `a ${link} b`;
        expect(maskCrossServiceText(text, services, grants), link).toBe(`a ${MASKED} b`);
        expect((await run(notion, text)).text, link).toBe(`a ${MASKED} b`);
      }
    }
    for (const url of [
      file,
      `${file}?usp=sharing`,
      `https://docs.google.com/document/d/${a}/edit#heading=h.abc`,
      `https://drive.google.com/open?id=${a}&usp=sharing`,
    ]) {
      for (const link of [url, `[Granted label](${url})`, `<a href="${url}">Granted label</a>`]) {
        expect(maskCrossServiceText(link, services, grants)).toBe(link);
        expect((await run(notion, link)).text).toBe(link);
      }
    }
  });

  it('masks unverified Drive, Docs, Sheets and Slides references in Notion output', async () => {
    const payload = [
      `Allowed [Plan Doc](https://docs.google.com/document/d/${DRIVE_ALLOWED}/edit?usp=sharing).`,
      `Denied [Payroll Secret](https://drive.google.com/file/d/${DRIVE_DENIED}/view).`,
      `Image ![Salary Chart](https://drive.google.com/uc?id=${DRIVE_DENIED}&export=view)`,
      `<a href="https://docs.google.com/spreadsheets/d/${DRIVE_DENIED}/edit">Salary Sheet</a>`,
      `<A HREF='https://drive.google.com/drive/folders/${DRIVE_ALLOWED}'>Team Folder</A>`,
      `<a href="https:&#x2F;&#x2F;docs.google.com/presentation/d/${DRIVE_DENIED}">Board Deck</a>`,
      `bare https://docs.google.com/presentation/d/${DRIVE_DENIED}/edit#slide=id.p1, ok`,
      `bare allowed https://drive.google.com/open?id=${DRIVE_ALLOWED}.`,
      `schemeless sheets.google.com/spreadsheets/d/${DRIVE_DENIED}`,
      `case https://drive.google.com/file/d/${DRIVE_ALLOWED.toLowerCase()}/view`,
      `root https://drive.google.com/drive/folders/root`,
      `home https://drive.google.com/drive/my-drive?id=${DRIVE_ALLOWED}`,
      `empty https://drive.google.com/file/d/`,
      `label-only https://drive.google.com/file/d/1LabelOnlyAbCdEfGhIjKlMnOpQrX/view`,
      `write-only https://drive.google.com/file/d/${DRIVE_WRITE_ONLY}/view`,
      `foreign https://drive.google.com/file/d/${DRIVE_FOREIGN}/view`,
      `wrapped https://www.google.com/url?q=https%3A%2F%2Fdrive.google.com%2Ffile%2Fd%2F${DRIVE_DENIED}`,
      `encoded [Hidden Budget](https://drive%2Egoogle%2Ecom/file/d/${DRIVE_DENIED})`,
      `userinfo https://user@drive.google.com/file/d/${DRIVE_ALLOWED}/view`,
      `unrelated https://example.com/docs?id=${DRIVE_ALLOWED} and https://drive.google.com.evil.example/x`,
      `same-service https://www.notion.so/Secret-${NOTION_DENIED}`,
    ].join('\n');
    const { result, text } = await run(notion, payload);
    expect(result.isError).toBe(false);
    for (const kept of [
      `[Plan Doc](https://docs.google.com/document/d/${DRIVE_ALLOWED}/edit?usp=sharing).`,
      `<A HREF='https://drive.google.com/drive/folders/${DRIVE_ALLOWED}'>Team Folder</A>`,
      `bare allowed https://drive.google.com/open?id=${DRIVE_ALLOWED}.`,
      `unrelated https://example.com/docs?id=${DRIVE_ALLOWED} and ${MASKED}`,
      `same-service https://www.notion.so/Secret-${NOTION_DENIED}`,
    ]) {
      expect(text).toContain(kept);
    }
    for (const hidden of [
      DRIVE_DENIED,
      'Payroll Secret',
      'Salary Chart',
      'Salary Sheet',
      'Board Deck',
      'Hidden Budget',
      DRIVE_ALLOWED.toLowerCase(),
      'folders/root',
      'my-drive',
      '1LabelOnly',
      DRIVE_WRITE_ONLY,
      DRIVE_FOREIGN,
      'user@drive',
    ]) {
      expect(text, hidden).not.toContain(hidden);
    }
    expect(text).toContain(`Denied ${MASKED}.`);
    expect(text).toContain(`bare ${MASKED}, ok`);
    expect(text).toContain(`empty ${MASKED}`);
  });

  it('masks unverified Notion references in Drive output and keeps Drive links', async () => {
    const payload = {
      fileContent: [
        `Roadmap [Roadmap](https://www.notion.so/acme/Roadmap-${NOTION_ALLOWED_COMPACT})`,
        `Hyphenated https://notion.so/${NOTION_ALLOWED}`,
        `Secret [Secret Plan](https://acme.notion.site/Secret-Plan-${NOTION_DENIED})`,
        `<a href="https://www.notion.com/p/${NOTION_DENIED}">Layoffs Draft</a>`,
        `child https://www.notion.so/Child-${NOTION_CHILD.replace(/-/g, '')}`,
        `peek https://www.notion.so/${NOTION_ALLOWED_COMPACT}?v=1&p=${NOTION_DENIED}`,
        `view https://www.notion.so/${NOTION_ALLOWED_COMPACT}?v=${NOTION_DENIED.replace(/^9/, 'c')}`,
        `bare notion.so/${NOTION_DENIED}`,
        `workspace https://www.notion.so/acme`,
        `self https://drive.google.com/file/d/${DRIVE_DENIED}/view`,
      ].join('\n'),
    };
    const { text } = await run(gdrive, payload, {});
    const content = JSON.parse(text).fileContent as string;
    expect(content).toContain(
      `Roadmap [Roadmap](https://www.notion.so/acme/Roadmap-${NOTION_ALLOWED_COMPACT})`,
    );
    expect(content).toContain(`Hyphenated https://notion.so/${NOTION_ALLOWED}`);
    expect(content).toContain(
      `view https://www.notion.so/${NOTION_ALLOWED_COMPACT}?v=${NOTION_DENIED.replace(/^9/, 'c')}`,
    );
    expect(content).toContain(`self https://drive.google.com/file/d/${DRIVE_DENIED}/view`);
    for (const hidden of [
      NOTION_DENIED,
      'Secret Plan',
      'Layoffs Draft',
      NOTION_CHILD.replace(/-/g, ''),
      'notion.so/acme\n',
      'notion.site',
      'notion.com',
    ]) {
      expect(content, hidden).not.toContain(hidden);
    }
    expect(content).toContain(`workspace ${MASKED}`);
  });

  it('masks both services in third-party output and traverses nested keys and values', async () => {
    const deniedDrive = `https://drive.google.com/file/d/${DRIVE_DENIED}/view`;
    const deniedNotion = `https://www.notion.so/Secret-${NOTION_DENIED}`;
    const allowedDrive = `https://drive.google.com/file/d/${DRIVE_ALLOWED}/view`;
    const payload = {
      items: [
        { title: `[Payroll](${deniedDrive})`, links: [deniedNotion, allowedDrive] },
        { [deniedDrive]: 'key', nested: { deep: [[`<a href="${deniedNotion}">Plan</a>`]] } },
      ],
      count: 2,
      flag: true,
      none: null,
    };
    const { text } = await run(wiki, payload);
    const parsed = JSON.parse(text);
    expect(parsed.count).toBe(2);
    expect(parsed.flag).toBe(true);
    expect(parsed.none).toBeNull();
    expect(parsed.items[0]).toEqual({ title: MASKED, links: [MASKED, allowedDrive] });
    expect(parsed.items[1]).toEqual({ [MASKED]: 'key', nested: { deep: [[MASKED]] } });
    for (const hidden of [DRIVE_DENIED, NOTION_DENIED, 'Payroll', 'Plan']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('masks every recognized Drive host, even when it is the only reference', async () => {
    for (const url of [
      `https://drive.usercontent.google.com/download?id=${DRIVE_DENIED}`,
      `https://drive.google.com/file/d/${DRIVE_DENIED}/view`,
      `https://docs.google.com/document/d/${DRIVE_DENIED}/edit`,
      `https://sheets.google.com/spreadsheets/d/${DRIVE_DENIED}/edit`,
      `https://slides.google.com/presentation/d/${DRIVE_DENIED}/edit`,
    ]) {
      const { text } = await run(notion, `[Payroll](${url})`);
      expect(text, url).toBe(MASKED);
      expect((await run(notion, `see ${url}`)).text, url).toBe(`see ${MASKED}`);
    }
    const allowed = `https://drive.usercontent.google.com/download?id=${DRIVE_ALLOWED}`;
    expect((await run(notion, `[Ok](${allowed})`)).text).toBe(`[Ok](${allowed})`);
  });

  it.each([
    ['notion', `https://drive.google.com/file/d/${DRIVE_DENIED}/view`],
    ['gdrive', `https://www.notion.so/Secret-${NOTION_DENIED}`],
  ] as const)('masks reference-style links and their labels in %s output', async (id, url) => {
    const adapter = id === 'notion' ? notion : gdrive;
    for (const usage of ['[Payroll][r]', '[Payroll] [r]', '[r][]', '[r]', '![Payroll][R]']) {
      const label = usage.includes('Payroll') ? 'Payroll' : 'r';
      const payload = `Intro ${usage.replace(/\br\b/, label === 'r' ? 'Payroll' : 'r')} end\n\n[${
        label === 'r' ? 'Payroll' : 'r'
      }]: ${url} "Title"\n`;
      const { text } = await run(adapter, payload);
      expect(text, payload).not.toContain('Payroll');
      expect(text, payload).not.toContain(url);
      expect(text, payload).toContain('Intro ');
    }
    // References to unrelated or allowed definitions keep their labels.
    const ok = `https://example.com/x`;
    expect((await run(adapter, `[Kept][k]\n\n[k]: ${ok}\n`)).text).toBe(
      `[Kept][k]\n\n[k]: ${ok}\n`,
    );
  });

  it.each([
    ['notion', `https://drive.google.com/file/d/${DRIVE_DENIED}/view`],
    ['gdrive', `https://www.notion.so/Secret-${NOTION_DENIED}`],
  ] as const)('masks HTML anchors whose attributes contain ">" in %s output', async (id, url) => {
    const adapter = id === 'notion' ? notion : gdrive;
    for (const anchor of [
      `<a title="Q4 > Q3" href="${url}">Payroll</a>`,
      `<a title='a>b' href='${url}' data-x="1>0">Payroll</a>`,
      `<a href="${url}" title="Q4 > Q3">Payroll</a>`,
      `<a href="${url}"><a-icon>Payroll</a-icon></a>`,
      `<a href="${url}"><abbr>Pay</abbr><a-b x="1">roll</a-b><area>Payroll</a>`,
      `<a\nhref="${url}"\n><span>Payroll</span></a\n>`,
    ]) {
      const { text } = await run(adapter, `before ${anchor} after`);
      expect(text, anchor).toBe(`before ${MASKED} after`);
    }
  });

  it('judges bare URLs with Unicode paths and queries as a whole', async () => {
    const deniedPeek = `https://www.notion.so/Public-${NOTION_ALLOWED_COMPACT}?x=한글&p=${NOTION_DENIED}`;
    const deniedSlug = `https://www.notion.so/급여-명세-${NOTION_DENIED}`;
    const allowedSlug = `https://www.notion.so/로드맵-${NOTION_ALLOWED_COMPACT}`;
    const { text } = await run(
      gdrive,
      `a ${deniedPeek} b ${deniedSlug} c ${allowedSlug} d ${allowedSlug}?q=é`,
    );
    expect(text).toBe(`a ${MASKED} b ${MASKED} c ${allowedSlug} d ${allowedSlug}?q=é`);
    const drive = `https://drive.google.com/file/d/${DRIVE_DENIED}/view?title=급여`;
    expect((await run(notion, `x ${drive}。次`)).text).toBe(`x ${MASKED}。次`);
    expect((await run(notion, `x ${drive}\u3000y`)).text).toBe(`x ${MASKED}\u3000y`);
  });

  it.each([
    [
      'notion',
      `https://drive.google.com/file/d/${DRIVE_DENIED}/view`,
      `https://drive.google.com/file/d/${DRIVE_ALLOWED}/view`,
    ],
    [
      'gdrive',
      `https://www.notion.so/Secret-${NOTION_DENIED}`,
      `https://www.notion.so/Roadmap-${NOTION_ALLOWED_COMPACT}`,
    ],
  ] as const)(
    'masks only the denied cell of a Markdown table in %s output',
    async (id, denied, allowed) => {
      const adapter = id === 'notion' ? notion : gdrive;
      expect((await run(adapter, `|${denied}|Summary|${allowed}|`)).text).toBe(
        `|${MASKED}|Summary|${allowed}|`,
      );
      expect((await run(adapter, `${denied}{x}${allowed}^y\\z`)).text).toBe(
        `${MASKED}{x}${allowed}^y\\z`,
      );
      // A renderer links a glued run as one URL, so it is judged (and masked) as a whole.
      expect((await run(adapter, `${allowed},${denied}`)).text).toBe(MASKED);
      expect((await run(adapter, `${allowed}, ${denied}`)).text).toBe(`${allowed}, ${MASKED}`);
    },
  );

  const DIRECTIONS = [
    [
      'notion',
      `https://drive.google.com/file/d/${DRIVE_DENIED}/view`,
      `https://drive.google.com/file/d/${DRIVE_ALLOWED}/view`,
    ],
    [
      'gdrive',
      `https://www.notion.so/Secret-${NOTION_DENIED}`,
      `https://www.notion.so/Roadmap-${NOTION_ALLOWED_COMPACT}`,
    ],
  ] as const;
  const adapterFor = (id: 'notion' | 'gdrive') => (id === 'notion' ? notion : gdrive);

  it.each(DIRECTIONS)(
    'masks whole inline links with nested labels and escaped titles in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      const deep = `${'['.repeat(300)}Payroll${']'.repeat(300)}`;
      for (const link of [
        `[Payroll [FY [Q1]]](${denied})`,
        `[${deep}](${denied})`,
        `[Pay\\]roll \\[FY [Q1]](${denied})`,
        `![Payroll [chart]](${denied})`,
        `[Payroll [x]](<${denied}>)`,
        `[Payroll](${denied} "Q4 \\"Payroll\\" plan")`,
        `[Payroll](${denied} 'Q4 \\'Payroll\\' plan')`,
        `[Payroll](${denied} (Q4 \\(Payroll\\) plan))`,
        `[Payroll](  ${denied}\n  "Q4 \\"Payroll\\" plan"  )`,
        `[Payroll](${denied}?x=(1))`,
      ]) {
        const { text } = await run(adapter, `before ${link} after`);
        expect(text, link).toBe(`before ${MASKED} after`);
      }
      for (const link of [
        `[Plan [FY [Q1]]](${allowed})`,
        `[${'['.repeat(300)}Plan${']'.repeat(300)}](${allowed})`,
        `![Chart](<${allowed}> "T \\"q\\" x")`,
        `[Plan](${allowed} 'it\\'s')`,
      ]) {
        const { text } = await run(adapter, `before ${link} after`);
        expect(text, link).toBe(`before ${link} after`);
      }
      // Recovery after unmatched brackets.
      expect((await run(adapter, `[[[ open [Payroll](${denied}) tail`)).text).toBe(
        `[[[ open ${MASKED} tail`,
      );
    },
  );

  it.each(DIRECTIONS)(
    'masks reference links whose definition destination is on the next line in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      for (const eol of ['\n', '\r\n']) {
        const cases: [string, string][] = [
          [
            `Intro [Payroll [FY]][r] end${eol}${eol}[r]:${eol}   ${denied}${eol}  "Q4 \\"Payroll\\""${eol}${eol}Outro`,
            `Intro ${MASKED} end${eol}${eol}${MASKED}${eol}${eol}Outro`,
          ],
          [
            `Intro [Payroll][] end${eol}${eol}  [PAYROLL]:${eol}<${denied}>${eol}Outro`,
            // The definition's own indentation is part of the masked definition.
            `Intro ${MASKED} end${eol}${eol}${MASKED}${eol}Outro`,
          ],
          [
            `Intro [Pay   roll] end${eol}${eol}[pay roll]:${eol}\t${denied} 'T'${eol}Outro`,
            `Intro ${MASKED} end${eol}${eol}${MASKED}${eol}Outro`,
          ],
          [
            `Intro ![Payroll][R] end${eol}${eol}[r]: ${denied}${eol}Outro`,
            `Intro ${MASKED} end${eol}${eol}${MASKED}${eol}Outro`,
          ],
          [
            `[r]:${eol}${denied}${eol}${eol}Back [Payroll][r] end`,
            `${MASKED}${eol}${eol}Back ${MASKED} end`,
          ],
        ];
        for (const [input, expected] of cases) {
          const { text } = await run(adapter, input);
          expect(text, JSON.stringify(input)).toBe(expected);
        }
        const approved = `Keep [Plan [FY]][ok] and [ok]${eol}${eol}[ok]:${eol}  ${allowed}${eol}  "Title"${eol}Next ${denied}`;
        expect((await run(adapter, approved)).text).toBe(approved.replace(denied, MASKED));
        // A blank line ends a definition, so the destination is not taken from the paragraph.
        const broken = `[r]:${eol}${eol}${denied}`;
        expect((await run(adapter, broken)).text).toBe(`[r]:${eol}${eol}${MASKED}`);
      }
    },
  );

  it('masks bare URLs with apostrophes in paths and queries', async () => {
    for (const [adapter, input, expected] of [
      [gdrive, `a https://www.notion.so/Team's-Payroll-${NOTION_DENIED} b`, `a ${MASKED} b`],
      [
        gdrive,
        `a https://www.notion.so/${NOTION_ALLOWED_COMPACT}?q=O'Reilly&p=${NOTION_DENIED} b`,
        `a ${MASKED} b`,
      ],
      [
        gdrive,
        `a https://www.notion.so/Team's-Plan-${NOTION_ALLOWED_COMPACT}?q=O'Reilly b`,
        `a https://www.notion.so/Team's-Plan-${NOTION_ALLOWED_COMPACT}?q=O'Reilly b`,
      ],
      [
        notion,
        `a https://drive.google.com/file/d/${DRIVE_DENIED}/Team's-Payroll b`,
        `a ${MASKED} b`,
      ],
      [notion, `a https://drive.google.com/open?q=O'Reilly&id=${DRIVE_DENIED} b`, `a ${MASKED} b`],
      [
        notion,
        `a https://drive.google.com/open?q=O'Reilly&id=${DRIVE_ALLOWED} b`,
        `a https://drive.google.com/open?q=O'Reilly&id=${DRIVE_ALLOWED} b`,
      ],
      [
        notion,
        `quoted 'https://drive.google.com/file/d/${DRIVE_ALLOWED}/view' here`,
        `quoted 'https://drive.google.com/file/d/${DRIVE_ALLOWED}/view' here`,
      ],
    ] as const) {
      expect((await run(adapter, input)).text, input).toBe(expected);
    }
  });

  it.each(DIRECTIONS)(
    'keeps approved Markdown links followed by Korean text intact in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      for (const link of [
        `[Plan](${allowed})`,
        `[Plan](<${allowed}>)`,
        `[Plan](${allowed} "제목")`,
      ]) {
        const input = `${link}입니다. 그리고 ${denied}입니다 ${link}다음`;
        expect((await run(adapter, input)).text, link).toBe(
          // A bare URL has no delimiter, so adjacent letters belong to it (and are masked with it).
          `${link}입니다. 그리고 ${MASKED} ${link}다음`,
        );
      }
    },
  );

  it('judges a bare URL with entity-like or embedded-scheme query parts as one URL', async () => {
    const notionBase = `https://www.notion.so/${NOTION_ALLOWED_COMPACT}`;
    const deniedNotion = [
      // '&num' has no semicolon, so it is an ordinary query parameter, not '#'.
      `${notionBase}?q=O'Reilly&num=10&p=${NOTION_DENIED}`,
      `${notionBase}?q=1&colon=2&p=${NOTION_DENIED}`,
      // HTML text decodes a legacy name followed by letters: '&ampp=' reads as '&p='.
      `${notionBase}?q=1&ampp=${NOTION_DENIED}`,
      // A scheme inside the query does not start a second URL.
      `${notionBase}?q=O'Reilly&next=https://example.com/&p=${NOTION_DENIED}`,
      `https://www.notion.so/Secret-${NOTION_DENIED}?q=O'Reilly&next=https://example.com/&p=${NOTION_DENIED}`,
      `${notionBase}/https://example.com/?p=${NOTION_DENIED}`,
    ];
    for (const url of deniedNotion) {
      expect((await run(gdrive, `a ${url} b`)).text, url).toBe(`a ${MASKED} b`);
      expect((await run(gdrive, `a [Payroll](${url}) b`)).text, url).toBe(`a ${MASKED} b`);
      expect((await run(gdrive, `a <a href="${url}">Payroll</a> b`)).text, url).toBe(
        `a ${MASKED} b`,
      );
    }
    const deniedDrive = [
      `https://drive.google.com/open?id=${DRIVE_ALLOWED}&num=1&id=${DRIVE_DENIED}`,
      `https://drive.google.com/open?id=${DRIVE_ALLOWED}&next=https://example.com/&id=${DRIVE_DENIED}`,
      `https://drive.google.com/open?next=https://example.com/&id=${DRIVE_DENIED}`,
    ];
    for (const url of deniedDrive) {
      expect((await run(notion, `a ${url} b`)).text, url).toBe(`a ${MASKED} b`);
      expect((await run(notion, `a [Payroll](${url}) b`)).text, url).toBe(`a ${MASKED} b`);
    }
    for (const url of [
      `${notionBase}?q=O'Reilly&num=10`,
      `${notionBase}?a=1&amp;p=${NOTION_ALLOWED_COMPACT}`,
    ]) {
      expect((await run(gdrive, `a ${url} b`)).text, url).toBe(`a ${url} b`);
    }
  });

  it.each(DIRECTIONS)(
    'keeps an inline link after a whitespace-separated label intact in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      const definition = '\n\n[Plan]: https://example.com';
      for (const input of [
        `[x] [Plan](${allowed})입니다.${definition}`,
        `[x][Plan](${allowed})입니다.${definition}`,
        `[x] [Plan](<${allowed}> "제목")입니다.${definition}`,
      ]) {
        expect((await run(adapter, input)).text, input).toBe(input);
      }
      const payroll = '\n\n[Payroll]: https://example.com';
      for (const usage of [`[x] [Payroll](${denied})`, `[x][Payroll](${denied})`]) {
        const { text } = await run(adapter, `${usage}입니다.${payroll}`);
        expect(text, usage).not.toContain(denied);
        expect(text, usage).not.toMatch(/\[Payroll\]\(/);
        expect(text.endsWith(`${MASKED}입니다.${payroll}`), text).toBe(true);
      }
      // A denied definition still masks the whole construct.
      const deniedDefinition = `\n\n[Plan]: ${denied}`;
      expect((await run(adapter, `[x] [Plan](${allowed})입니다.${deniedDefinition}`)).text).toBe(
        `${MASKED}입니다.\n\n${MASKED}`,
      );
    },
  );

  it.each(DIRECTIONS)(
    'masks reference definitions inside block quotes and list items in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      for (const eol of ['\n', '\r\n']) {
        const cases: [string, string][] = [
          [
            `> [Payroll][r]${eol}>${eol}> [r]:${eol}>   ${denied}`,
            `> ${MASKED}${eol}>${eol}> ${MASKED}`,
          ],
          [`> [Payroll][r]${eol}>${eol}> [r]: ${denied}`, `> ${MASKED}${eol}>${eol}> ${MASKED}`],
          [
            `> > [r]:${eol}> >   ${denied}${eol}> >   "Q4 Payroll"${eol}${eol}[Payroll][r]`,
            `> > ${MASKED}${eol}${eol}${MASKED}`,
          ],
          [
            `- [Payroll][r]${eol}${eol}- [r]:${eol}  ${denied}`,
            `- ${MASKED}${eol}${eol}- ${MASKED}`,
          ],
          [`1. [Payroll][r]${eol}2. [r]: ${denied}`, `1. ${MASKED}${eol}2. ${MASKED}`],
          [
            `> [Pay${eol}> roll][]${eol}>${eol}> [pay roll]: ${denied}`,
            `> ${MASKED}${eol}>${eol}> ${MASKED}`,
          ],
        ];
        for (const [input, expected] of cases) {
          expect((await run(adapter, input)).text, JSON.stringify(input)).toBe(expected);
        }
        const approved = `> [Plan][ok]${eol}>${eol}> [ok]:${eol}>   ${allowed}${eol}> "T"`;
        expect((await run(adapter, approved)).text).toBe(approved);
        // A quoted blank line ends a definition.
        expect((await run(adapter, `> [r]:${eol}>${eol}> ${denied}`)).text).toBe(
          `> [r]:${eol}>${eol}> ${MASKED}`,
        );
      }
    },
  );

  it.each(DIRECTIONS)(
    'treats brackets inside inline code as label text in %s output',
    async (id, denied, allowed) => {
      const adapter = adapterFor(id);
      for (const link of [
        `[Payroll \`]\` Q1](${denied})`,
        `[Payroll \`\`a]\`b\`\` Q1](${denied})`,
        `[Payroll \`[\` Q1](${denied})`,
        `[Pay\`roll](${denied})`,
        `[Payroll \\\`](${denied})`,
      ]) {
        expect((await run(adapter, `before ${link} after`)).text, link).toBe(
          `before ${MASKED} after`,
        );
      }
      const kept = `before [Plan \`]\` Q1](${allowed}) after`;
      expect((await run(adapter, kept)).text).toBe(kept);
      // A code span renders literally, so only its URL is masked.
      expect((await run(adapter, `\`[Payroll](${denied})\` tail`)).text).toBe(
        `\`[Payroll](${MASKED})\` tail`,
      );
    },
  );

  it('masks Markdown-escaped references even when they are the only reference', async () => {
    const drive = `https://drive\\.google.com/file/d/${DRIVE_DENIED}/view`;
    const notionUrl = `https://www\\.notion\\.so/Secret-${NOTION_DENIED}`;
    for (const [adapter, url] of [
      [notion, drive],
      [notion, `https://drive.google\\.com/file/d/${DRIVE_DENIED}/view`],
      [gdrive, notionUrl],
    ] as const) {
      expect((await run(adapter, `[Payroll [FY [Q1]]](${url})`)).text, url).toBe(MASKED);
      expect((await run(adapter, `[Payroll][r]\n\n[r]: ${url}`)).text, url).toBe(
        `${MASKED}\n\n${MASKED}`,
      );
      expect((await run(adapter, `see ${url} end`)).text, url).toBe(`see ${MASKED} end`);
    }
    const kept = `[Plan](https://drive\\.google.com/file/d/${DRIVE_ALLOWED}/view) and https://drive\\.google.com/file/d/${DRIVE_ALLOWED}/view`;
    expect((await run(notion, kept)).text).toBe(kept);
  });

  it('keeps every value when masked object keys collide', async () => {
    const first = `https://drive.google.com/file/d/${DRIVE_DENIED}/view`;
    const second = `https://docs.google.com/document/d/${DRIVE_FOREIGN}/edit`;
    const { text } = await run(notion, { [MASKED]: 'kept', [first]: 'first', [second]: 'second' });
    expect(JSON.parse(text)).toEqual({
      [MASKED]: 'kept',
      [`${MASKED} (2)`]: 'first',
      [`${MASKED} (3)`]: 'second',
    });
    // Unchanged keys keep their names even when a masked key comes first.
    const later = await run(notion, { [first]: 'first', [MASKED]: 'kept', [`${MASKED} (2)`]: 'x' });
    expect(JSON.parse(later.text)).toEqual({
      [`${MASKED} (3)`]: 'first',
      [MASKED]: 'kept',
      [`${MASKED} (2)`]: 'x',
    });
    expect(later.text).not.toContain(DRIVE_DENIED);
    const many = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, n) => [`${first}?n=${n}`, n]),
    );
    const started = performance.now();
    const masked = JSON.parse((await run(notion, many)).text);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(Object.values(masked)).toEqual(Object.values(many));
  });

  it('fails closed when Markdown scanning exceeds its budget', async () => {
    const denied = `https://drive.google.com/file/d/${DRIVE_DENIED}`;
    const deep = `${'['.repeat(20_000)}Payroll${']'.repeat(20_000)}(${denied})`;
    const unclosed = `[a](${'x'.repeat(100)}`.repeat(10_000);
    const started = performance.now();
    expect((await run(notion, `head ${deep} tail`)).text).toBe(`head ${MASKED} tail`);
    const { text } = await run(notion, `head ${unclosed} [Secret](${denied}) tail`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(text.startsWith('head [a](')).toBe(true);
    for (const hidden of [DRIVE_DENIED, 'Secret']) expect(text).not.toContain(hidden);
  });

  it('masks large and adversarial payloads in linear time', async () => {
    const denied = `https://drive.google.com/file/d/${DRIVE_DENIED}`;
    const payload = [
      randomBytes(600_000).toString('base64'),
      '<a href="x" '.repeat(5_000),
      '<a title="'.repeat(5_000),
      "<a b='>".repeat(5_000),
      '[x]\n'.repeat(5_000),
      `[r]: https://drive.google.com/file/d/${DRIVE_DENIED}\n`,
      'https://example.com/a,'.repeat(5_000),
      '['.repeat(20_000),
      'a.'.repeat(50_000),
      `tail [Secret](${denied})`,
    ].join(' ');
    const started = performance.now();
    const { text } = await run(notion, payload);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(text).not.toContain(DRIVE_DENIED);
    expect(text).toContain(`tail ${MASKED}`);
  });

  it('reads session rules from the database when they are omitted', async () => {
    db.insert(schema.workSessions)
      .values({
        id: sessionId,
        userId: 'u1',
        label: 'Mixed',
        bindingKind: 'profile_url',
        externalKey: 'mixed',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    for (const { id, adapterId, selector, actions, displayLabel } of sessionRules.filter(
      (r) => r.sessionId === sessionId,
    )) {
      db.insert(schema.sessionScopeRules)
        .values({
          id,
          userId: 'u1',
          sessionId,
          adapterId,
          selectorType: 'hierarchy',
          selector,
          actions,
          displayLabel,
          addedVia: 'initial_bind',
          createdAt: 1,
        })
        .run();
    }
    const payload = `a https://drive.google.com/file/d/${DRIVE_ALLOWED}/view b https://drive.google.com/file/d/${DRIVE_DENIED}/view`;
    expect((await run(notion, payload, { sessionRules: null })).text).toBe(
      `a https://drive.google.com/file/d/${DRIVE_ALLOWED}/view b ${MASKED}`,
    );
    // Another user's lookup of the same session ID finds no grants.
    expect((await run(notion, payload, { sessionRules: null, userId: 'u2' })).text).toBe(
      `a ${MASKED} b ${MASKED}`,
    );
    db.update(schema.workSessions).set({ status: 'revoked' }).run();
    expect((await run(notion, payload, { sessionRules: null })).text).toBe(
      `a ${MASKED} b ${MASKED}`,
    );
  });

  it('keeps errors opaque and writes one metadata-only audit row per call', async () => {
    const opaque = { content: [{ type: 'text', text: ACCESS_DENIED_OR_NOT_FOUND }], isError: true };
    gdrive.outcome = () => ({
      decision: 'DENY',
      reasonCode: 'OUT_OF_SCOPE',
      targetId: DRIVE_DENIED,
    });
    const call = () =>
      runAdapterTool({
        db,
        now: () => 1,
        adapter: gdrive,
        toolName: 'gdrive_read',
        args: {},
        userId: 'u1',
        sessionId,
        rules: sessionRules,
        sessionRules,
        transport,
        sessionCaps,
      });
    await expect(call()).resolves.toEqual(opaque);
    gdrive.outcome = () => {
      throw new Error(`upstream failure ${DRIVE_DENIED} Payroll`);
    };
    await expect(call()).resolves.toEqual(opaque);
    gdrive.outcome = () => ({
      decision: 'ALLOW',
      reasonCode: 'OK',
      sanitizedPayload: { big: 1n },
      targetId: DRIVE_ALLOWED,
    });
    await expect(call()).resolves.toEqual(opaque);
    await run(gdrive, 'ok', { targetId: DRIVE_ALLOWED });
    await run(gdrive, 'ok', { targetId: 'Payroll' });
    await run(gdrive, 'ok');
    const notionTarget = randomUUID();
    await run(notion, 'ok', { targetId: notionTarget });
    const rows = db.select().from(schema.auditLogs).all();
    expect(
      rows.map(({ decision, reasonCode, targetId }) => [decision, reasonCode, targetId]),
    ).toEqual([
      ['DENY', 'OUT_OF_SCOPE', hashOf('gdrive', DRIVE_DENIED)],
      ['DENY', 'ADAPTER_ERROR', null],
      ['DENY', 'SERIALIZATION_ERROR', hashOf('gdrive', DRIVE_ALLOWED)],
      // The synthetic adapter makes no upstream call, so its targetId is unverified.
      ['ALLOW', 'OK', hashOf('gdrive', DRIVE_ALLOWED)],
      ['ALLOW', 'OK', hashOf('gdrive', 'Payroll')],
      ['ALLOW', 'OK', null],
      ['ALLOW', 'OK', notionTarget],
    ]);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('Payroll');
    expect(serialized).not.toContain(DRIVE_DENIED);
  });
});

describe.each(['HTTP', 'in-process'] as const)(
  'runAdapterTool audit verification from upstream evidence (%s)',
  (mode) => {
    const userId = 'u1';
    const sessionId = randomUUID();
    const FILE = '1AllowedAbCdEfGhIjKlMnOpQrStU';
    const PARENT = '1ParentAbCdEfGhIjKlMnOpQr';
    const SHARED = '0AbCdEfGhIjKlUk9PVA';
    const TARGET = '1a_B-c2D3e';
    const OTHER = '1OtherAbCdEfGhIjKlMnOpQrStUvW';
    let db: ReturnType<typeof openDatabase>;
    let google: Awaited<ReturnType<typeof startMockGoogleUpstream>>;
    let bearer: string;

    beforeEach(async () => {
      google = await startMockGoogleUpstream({ http: mode === 'HTTP' });
      google.addFiles(
        {
          id: FILE,
          title: 'Payroll',
          mimeType: 'application/vnd.google-apps.shortcut',
          parentId: PARENT,
          sharedDriveId: SHARED,
          shortcutDetails: { targetId: TARGET },
        },
        { id: OTHER, title: 'Other', mimeType: 'text/plain', parentId: PARENT },
      );
      db = openDatabase(':memory:');
      db.insert(schema.users)
        .values({ id: userId, email: 'u1@example.com', passwordHash: 'test', createdAt: 1 })
        .run();
      vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
      // A bare randomToken(12) bearer that starts with '1', as a Drive ID might.
      do bearer = randomBytes(12).toString('base64url');
      while (!bearer.startsWith('1'));
      seedBearer(bearer);
      transport = new UpstreamTransport({ vault, fetch: google.fetch });
    });
    afterEach(async () => {
      db?.$client.close();
      await google?.close();
    });
    let transport: UpstreamTransport;
    let vault: TokenVault;

    /** Issues a bearer through the mock and stores it as the user's Drive credential. */
    function seedBearer(value: string) {
      const tokens = google.issueTokens(undefined, undefined, value);
      vault.saveCredentials(
        userId,
        'gdrive',
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: null,
          scope: null,
          mcpEndpoint: google.mcpUrl,
          resource: null,
          tokenEndpoint: 'https://oauth2.googleapis.com/token',
          client: {
            clientId: google.clientId,
            clientSecret: google.clientSecret,
            authMethod: 'client_secret_post',
          },
        },
        1,
      );
    }
    /** A selector-valid base64url bearer of the given size with no recognizable token format. */
    function randomBearer(bytes: number) {
      let value: string;
      do value = randomBytes(bytes).toString('base64url');
      while (/^(?:scp_|smcp_|ya29|1\/\/|eyJ|root$)|^[a-f0-9]+$/i.test(value));
      return value;
    }

    const adapter = (
      decide: (result: unknown) => string | undefined,
      calls: Record<string, unknown>[] = [{ fileId: FILE }],
    ): ScopeAdapter => ({
      manifest: {
        id: 'gdrive',
        displayName: 'gdrive',
        upstreamEndpoint: 'https://drivemcp.googleapis.com/mcp/v1',
        authSpec: { kind: 'oauth2_gcp', scopes: [] },
        selectorSchema: { type: 'object' },
        exposedTools: [
          {
            name: 'gdrive_read',
            description: 'read',
            action: 'read',
            inputSchema: { type: 'object' },
            requiredUpstreamTools: ['get_file_metadata'],
          },
        ],
        upstreamAllowlist: [{ upstreamName: 'get_file_metadata', action: 'read' }],
      },
      browseScope: async () => {
        throw new Error('unused');
      },
      async executeTool({ upstream }) {
        let last: unknown;
        for (const args of calls) {
          try {
            last = await upstream.invoke('get_file_metadata', args);
          } catch {
            last = undefined;
          }
        }
        return {
          decision: 'ALLOW',
          reasonCode: 'OK',
          sanitizedPayload: 'ok',
          targetId: decide(last),
        };
      },
    });
    async function audit(scope: ScopeAdapter) {
      const result = await runAdapterTool({
        db,
        now: () => 1,
        adapter: scope,
        toolName: 'gdrive_read',
        args: {},
        userId,
        sessionId,
        rules: [
          {
            id: randomUUID(),
            sessionId,
            adapterId: 'gdrive',
            selectorType: 'hierarchy',
            selector: { resourceId: PARENT },
            actions: ['read'],
            displayLabel: 'x',
          },
        ],
        sessionRules: [],
        transport,
        sessionCaps: { has: async () => false, grant: async () => {} },
      });
      expect(result.isError).toBe(false);
      return db.select().from(schema.auditLogs).all().at(-1)?.targetId;
    }

    it.each(['structured', 'text'] as const)(
      'keeps IDs that the upstream returned verbatim (%s)',
      async (responseMode) => {
        google.responseMode = responseMode;
        for (const id of [FILE, PARENT, SHARED, TARGET]) {
          expect(await audit(adapter(() => id)), id).toBe(id);
        }
      },
    );

    const metadata = (extra: Record<string, unknown> = {}) => ({
      id: FILE,
      title: 'Payroll',
      mimeType: 'application/vnd.google-apps.document',
      ...extra,
    });
    const structured = (record: unknown, text = JSON.stringify(record)) => ({
      content: [{ type: 'text', text }],
      structuredContent: record,
    });
    it('keeps returned IDs that only start like a JWT and hashes encoded JSON', async () => {
      const claims = Buffer.from('{"sub":"123"}').toString('base64url');
      for (const [id, expected] of [
        ['eyJanuary1', 'eyJanuary1'],
        ['xyJanuary1', 'xyJanuary1'],
        ...ordinaryDriveIds.map((id) => [id, id] as const),
        ...[claims, ...encodedJsonIds].map((id) => [id, hashOf('gdrive', id)] as const),
      ] as const) {
        google.toolResult = () => structured(metadata({ id }));
        expect(await audit(adapter(() => id)), id).toBe(expected);
      }
    });

    const textOnly = (...texts: string[]) => ({
      content: texts.map((text) => ({ type: 'text', text })),
    });

    it.each([16, 54])(
      'hashes a %i-character bearer that only nested text names as an ID',
      async (length) => {
        const value = randomBearer(length === 16 ? 12 : 40);
        expect(value).toHaveLength(length);
        expect(
          validateSelector(DRIVE_SELECTOR, {
            resourceId: value,
            resourceType: 'file',
            includeDescendants: false,
          }),
        ).toBe(true);
        seedBearer(value);
        const record = metadata({ description: { text: JSON.stringify({ id: value }) } });
        for (const response of [structured(record), textOnly(JSON.stringify(record))]) {
          google.toolResult = () => response;
          expect(await audit(adapter(() => value))).toBe(hashOf('gdrive', value));
          // The legitimate ID from the same response is still evidence.
          expect(await audit(adapter(() => FILE))).toBe(FILE);
        }
        expect(google.toolCalls.map(({ token }) => token)).toContain(value);
        expect(JSON.stringify(db.select().from(schema.auditLogs).all())).not.toContain(value);
      },
    );

    it('takes evidence only from resource records in the MCP envelope', async () => {
      const smuggled = JSON.stringify({ id: bearer, fileId: bearer });
      const negatives: [string, unknown][] = [
        ['JSON string in an array', structured(metadata({ tags: [smuggled] }))],
        [
          'text-shaped object',
          structured(metadata({ description: { type: 'text', text: smuggled } })),
        ],
        ['description string', structured(metadata({ description: smuggled }))],
        [
          'nested content block',
          structured(metadata({ content: [{ type: 'text', text: smuggled }] })),
        ],
        [
          'nested envelope',
          structured(metadata({ result: { structuredContent: { id: bearer } } })),
        ],
        ['fileContent', structured({ fileContent: smuggled })],
        ['comment threads', structured({ fileContent: 'x', commentThreads: [{ id: bearer }] })],
        ['title', structured(metadata({ title: bearer }))],
        ['nested record', structured(metadata({ owner: { id: bearer } }))],
        ['malformed JSON', textOnly(JSON.stringify(metadata()), `{"id":"${bearer}"`)],
        ['scalar JSON', textOnly(JSON.stringify(metadata()), JSON.stringify(bearer))],
        ['plain text', textOnly(JSON.stringify(metadata()), `id: ${bearer}`)],
        [
          'non-text blocks',
          {
            content: [
              { type: 'text', text: JSON.stringify(metadata()) },
              { type: 'resource', resource: { uri: 'x', text: smuggled, id: bearer } },
              { type: 'json', id: bearer },
              { type: 'image', data: smuggled },
            ],
          },
        ],
        [
          'envelope metadata',
          { ...structured(metadata()), _meta: { id: bearer }, id: bearer, fileId: bearer },
        ],
        ['text conflicting with structuredContent', structured(metadata(), smuggled)],
      ];
      for (const [name, response] of negatives) {
        google.toolResult = () => response;
        expect(await audit(adapter(() => bearer)), name).toBe(hashOf('gdrive', bearer));
        if (JSON.stringify(response).includes(FILE)) {
          expect(await audit(adapter(() => FILE)), name).toBe(FILE);
        }
      }
      expect(JSON.stringify(db.select().from(schema.auditLogs).all())).not.toContain(bearer);
    });

    it.each(['structured', 'text'] as const)(
      'accepts fileId, search files and shortcut targets as evidence (%s)',
      async (mode) => {
        const wrap = (record: unknown) =>
          mode === 'structured' ? structured(record) : textOnly(JSON.stringify(record));
        const cases: [unknown, string[]][] = [
          [{ fileId: FILE, fileContent: 'body' }, [FILE]],
          [
            {
              files: [
                { id: OTHER, parentId: PARENT },
                { id: FILE, sharedDriveId: SHARED, shortcutDetails: { targetId: TARGET } },
              ],
              nextPageToken: 'next-page-token-1',
            },
            [OTHER, FILE, PARENT, SHARED, TARGET],
          ],
          [
            [{ id: OTHER }, { id: FILE }],
            [OTHER, FILE],
          ],
        ];
        for (const [record, ids] of cases) {
          google.toolResult = () => wrap(record);
          for (const id of ids) expect(await audit(adapter(() => id)), id).toBe(id);
          expect(await audit(adapter(() => 'next-page-token-1'))).toBe(
            hashOf('gdrive', 'next-page-token-1'),
          );
        }
      },
    );

    it('hashes a bearer token or an ID the upstream did not return in this call', async () => {
      expect(google.counts.initialize).toBe(0);
      for (const id of [bearer, OTHER, 'Payroll', '1NeverSeenAbCdEfGhIjKlMnOpQ']) {
        expect(await audit(adapter(() => id)), id).toBe(hashOf('gdrive', id));
      }
      expect(google.toolCalls.map(({ token }) => token)).toContain(bearer);
      // A requested fileId is only an argument, not evidence.
      expect(
        await audit(adapter(() => OTHER, [{ fileId: FILE }, { fileId: 'missing-id-123' }])),
      ).toBe(hashOf('gdrive', OTHER));
      expect(await audit(adapter(() => 'missing-id-123', [{ fileId: 'missing-id-123' }]))).toBe(
        hashOf('gdrive', 'missing-id-123'),
      );
      // Evidence does not carry over from an earlier call.
      expect(await audit(adapter(() => FILE))).toBe(FILE);
      expect(await audit(adapter(() => FILE, []))).toBe(hashOf('gdrive', FILE));
      const serialized = JSON.stringify(db.select().from(schema.auditLogs).all());
      expect(serialized).not.toContain(bearer);
      expect(serialized).not.toContain('Payroll');
    });
  },
);
