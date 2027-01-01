import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/node.js';
import {
  GOOGLE_OAUTH,
  loadVaultKeyring,
  schema,
  TokenVault,
  UpstreamAccessError,
  UpstreamConnector,
  UpstreamIdentityError,
  UpstreamOAuthStateError,
  UpstreamTransport,
} from '../src/index.js';
import {
  DRIVE_READONLY_SCOPE,
  type MockGoogleUpstream,
  startMockGoogleUpstream,
} from './support/mock-google-upstream.js';
import { startMockNotionUpstream } from './support/mock-notion-upstream.js';

const SCOPES = [DRIVE_READONLY_SCOPE, 'openid'];
const REDIRECT = 'http://localhost:3000/api/adapters/gdrive/callback';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe.each(['HTTP', 'in-process'] as const)('UpstreamConnector oauth2_gcp (%s)', (mode) => {
  let google: MockGoogleUpstream;
  let db: ReturnType<typeof openDatabase>;
  let vault: TokenVault;
  let connector: UpstreamConnector;
  let clock: number;
  const now = () => clock;

  beforeEach(async () => {
    clock = 1_800_000_000_000;
    google = await startMockGoogleUpstream({ http: mode === 'HTTP' });
    google.now = now;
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
    vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
    connector = new UpstreamConnector({ db, vault, fetch: google.fetch, now });
  });

  afterEach(async () => {
    db?.$client.close();
    await google?.close();
  });

  const auth = () => ({
    kind: 'oauth2_gcp' as const,
    clientId: google.clientId,
    clientSecret: google.clientSecret,
  });
  const begin = (userId = 'u1', adapterId = 'gdrive') =>
    connector.begin({
      userId,
      adapterId,
      mcpEndpoint: google.mcpUrl,
      redirectUri: REDIRECT,
      scopes: SCOPES,
      auth: auth(),
    });
  async function connect(userId = 'u1') {
    const { authorizationUrl } = await begin(userId);
    const callback = await google.authorize(authorizationUrl);
    return connector.complete({ userId, adapterId: 'gdrive', ...callback });
  }
  const stored = (userId = 'u1') => vault.loadCredentials(userId, 'gdrive');

  it('builds a static Google authorization URL with PKCE S256 and no resource or discovery', async () => {
    const { authorizationUrl } = await begin();
    const url = new URL(authorizationUrl);
    expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_OAUTH.authorizationEndpoint);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual({
      response_type: 'code',
      client_id: google.clientId,
      redirect_uri: REDIRECT,
      code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: 'S256',
      state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      scope: `${DRIVE_READONLY_SCOPE} openid`,
      access_type: 'offline',
      prompt: 'consent',
    });
    expect(url.searchParams.has('resource')).toBe(false);
    expect(authorizationUrl).not.toContain(google.clientSecret);
    expect(google.counts).toMatchObject({ authorize: 0, codeExchange: 0, jwks: 0 });
    const [row] = db.select().from(schema.upstreamOauthStates).all();
    expect(row?.encryptedBlob).not.toContain(google.clientSecret);
  });

  it('rejects missing static credentials and scopes other than drive.readonly + openid', async () => {
    const base = { userId: 'u1', adapterId: 'gdrive', mcpEndpoint: google.mcpUrl };
    for (const credentials of [
      { clientId: '', clientSecret: 'secret' },
      { clientId: 'client', clientSecret: '' },
      { clientId: undefined as unknown as string, clientSecret: 'secret' },
    ]) {
      await expect(
        connector.begin({
          ...base,
          redirectUri: REDIRECT,
          scopes: SCOPES,
          auth: { kind: 'oauth2_gcp', ...credentials },
        }),
      ).rejects.toThrow('Google OAuth client credentials are not configured');
    }
    for (const scopes of [
      [DRIVE_READONLY_SCOPE],
      ['https://www.googleapis.com/auth/drive', 'openid'],
      [...SCOPES, 'email'],
    ]) {
      await expect(
        connector.begin({ ...base, redirectUri: REDIRECT, scopes, auth: auth() }),
      ).rejects.toThrow('Unsupported Google OAuth scopes');
    }
    await expect(
      connector.begin({
        ...base,
        mcpEndpoint: 'http://drivemcp.example.com/mcp/v1',
        redirectUri: REDIRECT,
        scopes: SCOPES,
        auth: auth(),
      }),
    ).rejects.toThrow('Invalid upstream URL');
    expect(db.select().from(schema.upstreamOauthStates).all()).toHaveLength(0);
  });

  it('exchanges the code with client_secret_post and stores only a sha256(sub) fingerprint', async () => {
    await expect(connect()).resolves.toEqual({ accountChanged: true });
    const exchange = google.tokenRequests.at(-1);
    expect(exchange?.headers.get('authorization')).toBeNull();
    expect(Object.fromEntries(exchange?.params ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: expect.stringMatching(/^4\/mock-/),
      redirect_uri: REDIRECT,
      code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{64}$/),
      client_id: google.clientId,
      client_secret: google.clientSecret,
    });
    expect(google.counts.jwks).toBe(1);
    const credentials = stored()?.credentials;
    const tokens = google.lastTokens;
    expect(credentials).toEqual({
      accessToken: tokens?.access_token,
      refreshToken: tokens?.refresh_token,
      scope: `${DRIVE_READONLY_SCOPE} openid`,
      expiresAt: clock + 3_599_000,
      client: {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        authMethod: 'client_secret_post',
      },
      tokenEndpoint: GOOGLE_OAUTH.tokenEndpoint,
      revocationEndpoint: GOOGLE_OAUTH.revocationEndpoint,
      resource: null,
      mcpEndpoint: google.mcpUrl,
      accountKeyHash: sha256(google.subject),
      connectionId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    const persisted =
      JSON.stringify(credentials) +
      JSON.stringify(db.select().from(schema.upstreamCredentials).all());
    for (const secret of [google.subject, google.email, String(tokens?.id_token)]) {
      expect(persisted).not.toContain(secret);
    }
    expect(db.select().from(schema.upstreamOauthStates).all()).toHaveLength(0);
  });

  it('accepts the iss callback parameter only when it is Google', async () => {
    google.issParameter = true;
    await expect(connect()).resolves.toEqual({ accountChanged: true });
    const { authorizationUrl } = await begin();
    const callback = await google.authorize(authorizationUrl);
    await expect(
      connector.complete({
        userId: 'u1',
        adapterId: 'gdrive',
        ...callback,
        iss: 'https://evil.example',
      }),
    ).rejects.toBeInstanceOf(UpstreamOAuthStateError);
  });

  it('reports whether the reconnected account matches the previous fingerprint', async () => {
    await expect(connect()).resolves.toEqual({ accountChanged: true });
    const first = stored()?.credentials;
    await expect(connect()).resolves.toEqual({ accountChanged: false });
    const second = stored()?.credentials;
    expect(second?.accountKeyHash).toBe(first?.accountKeyHash);
    expect(second?.refreshToken).not.toBe(first?.refreshToken);

    google.subject = 'google-subject-2';
    await expect(connect()).resolves.toEqual({ accountChanged: true });
    const third = stored()?.credentials;
    expect(third?.accountKeyHash).toBe(sha256('google-subject-2'));
    // The previous account's refresh token is never carried over.
    expect(third?.refreshToken).toBe(google.lastTokens?.refresh_token);
    expect(third?.refreshToken).not.toBe(second?.refreshToken);

    // A prior credential without a fingerprint cannot prove the same account.
    const { accountKeyHash: _, ...legacy } = third ?? ({} as never);
    vault.saveCredentials('u1', 'gdrive', legacy, clock);
    await expect(connect()).resolves.toEqual({ accountChanged: true });

    // Another user's credential is never the comparison baseline.
    await expect(connect('u2')).resolves.toEqual({ accountChanged: true });
  });

  it.each([
    ['missing id_token', () => ({ omitIdToken: true })],
    ['wrong audience', () => ({ idTokenClaims: { aud: 'other-client', azp: 'other-client' } })],
    ['audience array without azp', () => ({ idTokenClaims: { aud: ['x', 'y'], azp: undefined } })],
    ['mismatched azp', () => ({ idTokenClaims: { azp: 'other-client' } })],
    ['wrong issuer', () => ({ idTokenClaims: { iss: 'https://accounts.example.com' } })],
    ['expired', () => ({ idTokenClaims: { exp: Math.floor(1_800_000_000_000 / 1000) - 1 } })],
    ['string exp', () => ({ idTokenClaims: { exp: '9999999999' } })],
    ['missing sub', () => ({ idTokenClaims: { sub: undefined } })],
    ['empty sub', () => ({ idTokenClaims: { sub: '' } })],
    ['numeric sub', () => ({ idTokenClaims: { sub: 12345 } })],
    ['foreign signature', () => ({ idTokenSignature: 'foreign' as const })],
    ['tampered signature', () => ({ idTokenSignature: 'tampered' as const })],
    ['unsigned', () => ({ idTokenSignature: 'none' as const, idTokenHeader: { alg: 'none' } })],
    ['HS256 header', () => ({ idTokenHeader: { alg: 'HS256' } })],
    ['unknown key ID', () => ({ idTokenHeader: { kid: 'unknown' } })],
    ['unavailable keys', () => ({ jwksStatus: 503 })],
    ['malformed JWT', () => ({ rawIdToken: 'not.a.jwt.value' })],
    ['non-JSON JWT', () => ({ rawIdToken: 'eyJ.e30.c2ln' })],
    ['future nbf', () => ({ idTokenClaims: { nbf: 1_800_000_600 } })],
    ['string nbf', () => ({ idTokenClaims: { nbf: '1799999000' } })],
    ['future iat', () => ({ idTokenClaims: { iat: 1_800_000_600 } })],
    ['string iat', () => ({ idTokenClaims: { iat: '1799999000' } })],
    ['non-string audience entry', () => ({ idTokenClaims: { aud: [google.clientId, 42] } })],
    ['empty audience array', () => ({ idTokenClaims: { aud: [], azp: undefined } })],
    ['numeric azp', () => ({ idTokenClaims: { azp: 42 } })],
    ['array issuer', () => ({ idTokenClaims: { iss: ['https://accounts.google.com'] } })],
  ])('rejects an ID token with %s and keeps the previous credential', async (_, override) => {
    await connect();
    const previous = stored()?.version;
    Object.assign(google, override());
    const error = await connect().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(UpstreamIdentityError);
    const text = `${String(error)} ${JSON.stringify(error)}`;
    expect(text).not.toContain(String(google.lastTokens?.id_token ?? '#'));
    expect(text).not.toContain(String(google.lastTokens?.access_token));
    expect(stored()?.version).toBe(previous);
    expect(db.select().from(schema.upstreamOauthStates).all()).toHaveLength(0);
  });

  it('accepts past nbf/iat, a bare issuer and a single-entry audience array', async () => {
    google.idTokenClaims = {
      nbf: 1_799_999_000,
      iat: 1_799_999_000,
      iss: 'accounts.google.com',
      aud: [google.clientId],
    };
    await expect(connect()).resolves.toEqual({ accountChanged: true });
    expect(stored()?.credentials.accountKeyHash).toBe(sha256(google.subject));
  });

  it('rejects forged, foreign, expired and replayed states', async () => {
    const { authorizationUrl } = await begin();
    const callback = await google.authorize(authorizationUrl);
    const complete = (overrides: Record<string, string>) =>
      connector.complete({ userId: 'u1', adapterId: 'gdrive', ...callback, ...overrides });
    await expect(complete({ state: 'forged' })).rejects.toBeInstanceOf(UpstreamOAuthStateError);
    await expect(complete({ userId: 'u2' })).rejects.toBeInstanceOf(UpstreamOAuthStateError);
    await expect(complete({ adapterId: 'notion' })).rejects.toBeInstanceOf(UpstreamOAuthStateError);
    await expect(complete({})).resolves.toEqual({ accountChanged: true });
    await expect(complete({})).rejects.toBeInstanceOf(UpstreamOAuthStateError);

    const late = await google.authorize((await begin()).authorizationUrl);
    clock += 600_001;
    await expect(
      connector.complete({ userId: 'u1', adapterId: 'gdrive', ...late }),
    ).rejects.toBeInstanceOf(UpstreamOAuthStateError);
    expect(google.counts.codeExchange).toBe(1);
  });

  it('discards an exchange that finishes after disconnect', async () => {
    const callback = await google.authorize((await begin()).authorizationUrl);
    google.exchangeGate = google.gate();
    const pending = connector.complete({ userId: 'u1', adapterId: 'gdrive', ...callback });
    await vi.waitFor(() => expect(google.counts.codeExchange).toBe(1), { interval: 5 });
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: false });
    google.exchangeGate.release();
    await expect(pending).rejects.toBeInstanceOf(UpstreamOAuthStateError);
    expect(stored()).toBeNull();
  });

  it('revokes with a token-only form POST, refresh token first', async () => {
    await connect();
    const { refreshToken, accessToken } = stored()?.credentials ?? {};
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: true });
    expect(stored()).toBeNull();
    expect(google.revocationRequests).toHaveLength(1);
    const [request] = google.revocationRequests;
    expect(request?.contentType).toMatch(/^application\/x-www-form-urlencoded/);
    expect(Object.fromEntries(request?.params ?? [])).toEqual({ token: refreshToken });
    expect(request?.headers.get('authorization')).toBeNull();
    expect(google.isRefreshTokenActive(String(refreshToken))).toBe(false);
    expect(google.isAccessTokenActive(String(accessToken))).toBe(false);
  });

  it('falls back to the access token and reports failed revocation', async () => {
    await connect();
    const first = stored()?.credentials;
    google.revocationStatus = (kind) => (kind === 'refresh' ? 503 : 200);
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: true });
    expect(google.revocationRequests.map(({ params }) => Object.fromEntries(params))).toEqual([
      { token: first?.refreshToken },
      { token: first?.accessToken },
    ]);

    google.revocationRequests.length = 0;
    await connect();
    google.revocationStatus = () => 400;
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: false });
    expect(google.revocationRequests).toHaveLength(2);
    expect(stored()).toBeNull();

    google.revocationRequests.length = 0;
    google.revocationStatus = () => 200;
    await connect();
    const current = stored()?.credentials;
    if (!current) throw new Error('Missing credential');
    vault.saveCredentials('u1', 'gdrive', { ...current, refreshToken: null }, clock);
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: true });
    expect(google.revocationRequests.map(({ params }) => Object.fromEntries(params))).toEqual([
      { token: current.accessToken },
    ]);
    await expect(connector.disconnect('u1', 'gdrive')).resolves.toEqual({ upstreamRevoked: false });
  });

  describe('transactional account-change and disconnect hooks (D7)', () => {
    const rulesTable = () =>
      db.$client.prepare('SELECT count(*) AS n FROM grants').get() as { n: number };
    beforeEach(() => {
      db.$client.exec('CREATE TABLE grants (id INTEGER PRIMARY KEY)');
    });
    const invalidate = (tx: { run: (query: ReturnType<typeof sql>) => unknown }) => {
      tx.run(sql`DELETE FROM grants`);
    };
    const seedGrant = () => db.$client.exec('INSERT INTO grants DEFAULT VALUES');
    const complete = async (
      subject: string,
      onAccountChanged?: Parameters<UpstreamConnector['complete']>[0]['onAccountChanged'],
    ) => {
      google.subject = subject;
      const callback = await google.authorize((await begin()).authorizationUrl);
      return connector.complete({
        userId: 'u1',
        adapterId: 'gdrive',
        ...callback,
        onAccountChanged,
      });
    };

    it('runs onAccountChanged only when the account is not proven the same', async () => {
      const calls: string[] = [];
      await expect(complete('sub-a', () => calls.push('first'))).resolves.toEqual({
        accountChanged: true,
      });
      seedGrant();
      await expect(complete('sub-a', () => calls.push('same'))).resolves.toEqual({
        accountChanged: false,
      });
      expect(rulesTable().n).toBe(1);
      await expect(complete('sub-b', invalidate)).resolves.toEqual({ accountChanged: true });
      expect(rulesTable().n).toBe(0);
      expect(calls).toEqual(['first']);
    });

    it('refuses a completion whose hook fails and keeps the previous credential', async () => {
      await complete('sub-a');
      seedGrant();
      const before = stored();
      await expect(
        complete('sub-b', (tx) => {
          invalidate(tx);
          throw new Error('blocked');
        }),
      ).rejects.toThrow('blocked');
      expect(stored()).toEqual(before);
      expect(stored()?.credentials.accountKeyHash).toBe(sha256('sub-a'));
      expect(rulesTable().n).toBe(1);
    });

    it('sets a new connection ID on every completion and keeps it on refresh', async () => {
      await complete('sub-a');
      const first = stored()?.credentials.connectionId;
      expect(first).toMatch(/^[0-9a-f]{32}$/);
      await complete('sub-a');
      expect(stored()?.credentials.connectionId).toMatch(/^[0-9a-f]{32}$/);
      expect(stored()?.credentials.connectionId).not.toBe(first);
    });

    it('refuses a disconnect whose hook fails, without contacting Google', async () => {
      await complete('sub-a');
      seedGrant();
      const before = stored();
      const revocations = google.counts.revoke;
      await expect(
        connector.disconnect('u1', 'gdrive', {
          onDisconnect: (tx) => {
            invalidate(tx);
            throw new Error('blocked');
          },
        }),
      ).rejects.toThrow('blocked');
      expect(stored()).toEqual(before);
      expect(rulesTable().n).toBe(1);
      expect(google.counts.revoke).toBe(revocations);
    });

    it('lets the disconnect hook keep an unverified or inactive credential local', async () => {
      await complete('sub-a');
      const seen: unknown[] = [];
      await expect(
        connector.disconnect('u1', 'gdrive', {
          onDisconnect: (tx, credential) => {
            seen.push(credential);
            invalidate(tx);
            return false;
          },
        }),
      ).resolves.toEqual({ upstreamRevoked: false });
      expect(seen).toEqual([{ status: 'active', verifiedAccount: true }]);
      expect(stored()).toBeNull();
      expect(google.counts.revoke).toBe(0);

      await complete('sub-a');
      const current = stored()?.credentials;
      if (!current) throw new Error('Missing credential');
      const { accountKeyHash: _omit, ...unverified } = current;
      vault.saveCredentials('u1', 'gdrive', unverified, clock);
      await connector.disconnect('u1', 'gdrive', {
        onDisconnect: (_tx, credential) => {
          seen.push(credential);
          return undefined;
        },
      });
      expect(seen.at(-1)).toEqual({ status: 'active', verifiedAccount: false });
      // A hook that does not refuse keeps the existing best-effort revocation.
      expect(google.counts.revoke).toBe(1);
      await connector.disconnect('u1', 'gdrive', {
        onDisconnect: (_tx, credential) => {
          seen.push(credential);
          return undefined;
        },
      });
      expect(seen.at(-1)).toBeNull();
    });
  });

  describe('account pins (D7)', () => {
    const transport = () => new UpstreamTransport({ vault, fetch: google.fetch, now });
    const invoke = (t: UpstreamTransport, pin?: ReturnType<UpstreamTransport['pinAccount']>) =>
      t.callTool({
        userId: 'u1',
        adapterId: 'gdrive',
        upstreamToolName: 'get_file_metadata',
        args: { fileId: 'FileId0123456789' },
        ...(pin && { pin }),
      });

    beforeEach(() => {
      google.addFiles({ id: 'FileId0123456789', title: 't', mimeType: 'text/plain' });
    });

    it('accepts a pinned call only while the same connection stays in place', async () => {
      await connect();
      const t = transport();
      const pin = t.pinAccount('u1', 'gdrive');
      await expect(invoke(t, pin)).resolves.toHaveProperty('structuredContent');
      // Reconnecting, even to the same account, refuses the old pin.
      await connect();
      expect(stored()?.credentials.accountKeyHash).toBe(pin.accountKeyHash);
      const calls = google.counts.toolCalls;
      await expect(invoke(t, pin)).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
      expect(() => pin.assert()).toThrow(UpstreamAccessError);
      expect(google.counts.toolCalls).toBe(calls);
      await expect(invoke(t, t.pinAccount('u1', 'gdrive'))).resolves.toBeTruthy();
    });

    it('refuses foreign, mismatched and fingerprintless pins', async () => {
      await connect();
      const t = transport();
      const foreign = transport().pinAccount('u1', 'gdrive');
      await expect(invoke(t, foreign)).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });
      const current = stored()?.credentials;
      if (!current) throw new Error('Missing credential');
      const { accountKeyHash: _omit, ...unverified } = current;
      vault.saveCredentials('u1', 'gdrive', unverified, clock);
      expect(() => t.pinAccount('u1', 'gdrive')).toThrow(
        expect.objectContaining({ code: 'REAUTH_REQUIRED' }),
      );
      expect(google.counts.toolCalls).toBe(0);
    });
  });
});

describe.each(['HTTP', 'in-process'] as const)('UpstreamConnector oauth21_dcr (%s)', (mode) => {
  it('keeps Notion discovery, registration and resource parameters unchanged', async () => {
    const notion = await startMockNotionUpstream({ http: mode === 'HTTP' });
    const db = openDatabase(':memory:');
    try {
      db.insert(schema.users)
        .values({ id: 'u1', email: 'u1@example.com', passwordHash: 'test', createdAt: 1 })
        .run();
      const vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
      const connector = new UpstreamConnector({
        db,
        vault,
        fetch: mode === 'HTTP' ? globalThis.fetch : notion.fetch,
      });
      const request = {
        userId: 'u1',
        adapterId: 'notion',
        mcpEndpoint: notion.mcpUrl,
        redirectUri: 'http://localhost:3000/api/adapters/notion/callback',
        scopes: [],
      };
      const authorize = async (authorizationUrl: string) => {
        const url = new URL(authorizationUrl);
        expect(url.searchParams.get('resource')).toBe(notion.mcpUrl);
        expect(url.searchParams.has('access_type')).toBe(false);
        const response = await (mode === 'HTTP' ? globalThis.fetch : notion.fetch)(url, {
          redirect: 'manual',
        });
        return new URL(response.headers.get('location') ?? '').searchParams;
      };
      const first = await authorize((await connector.begin(request)).authorizationUrl);
      await expect(
        connector.complete({
          userId: 'u1',
          adapterId: 'notion',
          state: first.get('state') ?? '',
          code: first.get('code') ?? '',
          iss: first.get('iss') ?? undefined,
        }),
      ).resolves.toEqual({ accountChanged: true });
      const credentials = vault.loadCredentials('u1', 'notion')?.credentials;
      expect(credentials?.resource).toBe(notion.mcpUrl);
      expect(credentials).not.toHaveProperty('accountKeyHash');
      expect(notion.counts).toMatchObject({ register: 1, codeExchange: 1 });

      // A pending state written before the authorization kind existed still completes as DCR.
      const second = await authorize((await connector.begin(request)).authorizationUrl);
      const [row] = db.select().from(schema.upstreamOauthStates).all();
      if (!row) throw new Error('Missing state');
      const { kind, ...legacy } = vault.decrypt(
        'u1',
        'oauth_state:notion',
        row.keyId,
        row.encryptedBlob,
      ) as Record<string, unknown>;
      expect(kind).toBe('oauth21_dcr');
      const { keyId, blob } = vault.encrypt('u1', 'oauth_state:notion', legacy);
      db.update(schema.upstreamOauthStates).set({ keyId, encryptedBlob: blob }).run();
      await expect(
        connector.complete({
          userId: 'u1',
          adapterId: 'notion',
          state: second.get('state') ?? '',
          code: second.get('code') ?? '',
          iss: second.get('iss') ?? undefined,
        }),
      ).resolves.toEqual({ accountChanged: true });

      await expect(connector.disconnect('u1', 'notion')).resolves.toEqual({
        upstreamRevoked: true,
      });
      expect(
        notion.revocationRequests
          .map((params) => [params.get('token_type_hint'), params.get('client_id')])
          .sort(),
      ).toEqual([
        ['access_token', expect.any(String)],
        ['refresh_token', expect.any(String)],
      ]);
    } finally {
      db.$client.close();
      await notion.close();
    }
  });
});
