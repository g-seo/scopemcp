import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { upstreamOauthStates as states } from './db/schema.js';
import {
  asRecord,
  normalizeTokenResponse,
  parseTokenJson,
  tokenRequest,
  upstreamUrl,
} from './upstream-http.js';
import {
  type TokenVault,
  type UpstreamClient,
  type UpstreamCredentials,
  VaultDecryptionError,
} from './vault.js';
import { claimUpstreamOauthState } from './write-guards.js';

/** Google's fixed OAuth 2.0 and OpenID Connect endpoints. Never taken from a token or metadata. */
export const GOOGLE_OAUTH = Object.freeze({
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
  issuer: 'https://accounts.google.com',
  issuers: Object.freeze(['https://accounts.google.com', 'accounts.google.com']),
  scopes: Object.freeze(['https://www.googleapis.com/auth/drive.readonly', 'openid']),
});

/** Clock skew tolerated for ID token nbf and iat, in seconds. */
const ID_TOKEN_SKEW_S = 60;

export type UpstreamAuthorization =
  { kind: 'oauth21_dcr' } | { kind: 'oauth2_gcp'; clientId: string; clientSecret: string };

/** The synchronous database transaction in which a connector commits a credential change. */
export type ConnectorTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export class UpstreamIdentityError extends Error {
  constructor() {
    super('Upstream identity could not be verified');
  }
}

/** Opaque, non-reversible fingerprint of a verified upstream account subject. */
export function accountKeyHash(sub: string): string {
  return createHash('sha256').update(sub).digest('hex');
}

export class UpstreamOAuthStateError extends Error {
  constructor() {
    super('Invalid upstream OAuth state');
  }
}

export interface PendingAuthorization {
  /** Missing in states created before static Google OAuth existed, which were all DCR. */
  kind?: UpstreamAuthorization['kind'];
  codeVerifier: string;
  client: UpstreamClient;
  tokenEndpoint: string;
  revocationEndpoint?: string | null;
  issuer: string;
  issParameterSupported?: boolean;
  resource: string | null;
  mcpEndpoint: string;
  redirectUri: string;
}

function stateHash(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function owner(userId: string, adapterId: string) {
  return and(eq(states.userId, userId), eq(states.adapterId, adapterId));
}

function dcrClient(data: Record<string, unknown>): UpstreamClient {
  const {
    client_id: clientId,
    client_secret: secret,
    token_endpoint_auth_method: authMethod = 'none',
  } = data;
  if (typeof clientId !== 'string' || !clientId) {
    throw new Error('Invalid upstream client registration');
  }
  if (authMethod === 'none') return { clientId, clientSecret: null, authMethod };
  if (
    (authMethod === 'client_secret_basic' || authMethod === 'client_secret_post') &&
    typeof secret === 'string' &&
    secret
  ) {
    return { clientId, clientSecret: secret, authMethod };
  }
  throw new Error('Unsupported upstream client authentication');
}

function base64url(value: string): Buffer {
  const decoded = Buffer.from(value, 'base64url');
  if (!/^[A-Za-z0-9_-]+$/.test(value) || decoded.toString('base64url') !== value) {
    throw new UpstreamIdentityError();
  }
  return decoded;
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/$/, '');
}

export class UpstreamConnector {
  private readonly db: Database;
  private readonly vault: TokenVault;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly revocationTimeoutMs: number;
  private readonly stateTtlMs: number;

  constructor({
    db,
    vault,
    fetch = globalThis.fetch,
    now = Date.now,
    requestTimeoutMs = 15_000,
    revocationTimeoutMs = 5_000,
    stateTtlMs = 600_000,
  }: {
    db: Database;
    vault: TokenVault;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    requestTimeoutMs?: number;
    revocationTimeoutMs?: number;
    stateTtlMs?: number;
  }) {
    this.db = db;
    this.vault = vault;
    this.fetch = fetch;
    this.now = now;
    this.requestTimeoutMs = requestTimeoutMs;
    this.revocationTimeoutMs = revocationTimeoutMs;
    this.stateTtlMs = stateTtlMs;
  }

  private async readMetadata(url: URL, init?: RequestInit) {
    const response = await this.fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Upstream OAuth discovery or registration failed');
    }
    const data = asRecord(await response.json());
    if (!data) throw new Error('Invalid upstream OAuth metadata');
    return data;
  }

  private async discoverResource(mcpEndpoint: URL) {
    const metadataPath = `${mcpEndpoint.origin}/.well-known/oauth-protected-resource`;
    const candidates = [
      {
        url: `${metadataPath}${mcpEndpoint.pathname}`,
        expected: mcpEndpoint.href,
      },
      { url: metadataPath, expected: mcpEndpoint.origin },
    ];
    for (const { url, expected } of candidates) {
      try {
        const metadata = await this.readMetadata(upstreamUrl(url));
        const resource = upstreamUrl(metadata.resource);
        if (
          withoutTrailingSlash(resource.href) !== withoutTrailingSlash(expected) ||
          !Array.isArray(metadata.authorization_servers)
        )
          continue;
        upstreamUrl(metadata.authorization_servers[0]);
        return {
          resource: metadata.resource as string,
          issuer: metadata.authorization_servers[0] as string,
        };
      } catch {
        // Try the origin-level discovery document when the endpoint has none.
      }
    }
    throw new Error('Upstream protected resource metadata is unavailable');
  }

  private async beginDcr(mcpEndpoint: string, redirectUri: string) {
    const { resource, issuer } = await this.discoverResource(upstreamUrl(mcpEndpoint));
    const issuerUrl = upstreamUrl(issuer);
    if (issuerUrl.href.includes('?')) throw new Error('Invalid upstream issuer');
    const issuerMetadata = new URL(
      `/.well-known/oauth-authorization-server${withoutTrailingSlash(issuerUrl.pathname)}`,
      issuerUrl,
    );
    const metadata = await this.readMetadata(issuerMetadata);
    if (
      metadata.issuer !== issuer ||
      !Array.isArray(metadata.code_challenge_methods_supported) ||
      !metadata.code_challenge_methods_supported.includes('S256') ||
      (metadata.response_types_supported !== undefined &&
        (!Array.isArray(metadata.response_types_supported) ||
          !metadata.response_types_supported.includes('code')))
    ) {
      throw new Error('Upstream authorization server does not support OAuth with PKCE S256');
    }
    const authorization = upstreamUrl(metadata.authorization_endpoint);
    const tokenEndpoint = upstreamUrl(metadata.token_endpoint).href;
    const revocationEndpoint =
      metadata.revocation_endpoint === undefined
        ? null
        : upstreamUrl(metadata.revocation_endpoint).href;
    const client = dcrClient(
      await this.readMetadata(upstreamUrl(metadata.registration_endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'ScopeMCP',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      }),
    );
    return {
      authorization,
      pending: {
        kind: 'oauth21_dcr' as const,
        client,
        tokenEndpoint,
        revocationEndpoint,
        issuer,
        issParameterSupported: metadata.authorization_response_iss_parameter_supported === true,
        resource,
      },
    };
  }

  private beginGcp(
    auth: Extract<UpstreamAuthorization, { kind: 'oauth2_gcp' }>,
    mcpEndpoint: string,
    scopes: readonly string[],
  ) {
    const { clientId, clientSecret } = auth;
    if (
      typeof clientId !== 'string' ||
      !clientId ||
      typeof clientSecret !== 'string' ||
      !clientSecret
    ) {
      throw new Error('Google OAuth client credentials are not configured');
    }
    upstreamUrl(mcpEndpoint);
    // Only read-only Drive access plus the OIDC subject used for same-account verification.
    if (
      scopes.length !== GOOGLE_OAUTH.scopes.length ||
      !GOOGLE_OAUTH.scopes.every((scope) => scopes.includes(scope))
    ) {
      throw new Error('Unsupported Google OAuth scopes');
    }
    return {
      authorization: new URL(GOOGLE_OAUTH.authorizationEndpoint),
      pending: {
        kind: 'oauth2_gcp' as const,
        client: { clientId, clientSecret, authMethod: 'client_secret_post' as const },
        tokenEndpoint: GOOGLE_OAUTH.tokenEndpoint,
        revocationEndpoint: GOOGLE_OAUTH.revocationEndpoint,
        issuer: GOOGLE_OAUTH.issuer,
        issParameterSupported: false,
        resource: null,
      },
    };
  }

  async prepareAuthorization({
    mcpEndpoint,
    redirectUri,
    scopes,
    auth = { kind: 'oauth21_dcr' },
  }: {
    mcpEndpoint: string;
    redirectUri: string;
    scopes: readonly string[];
    auth?: UpstreamAuthorization;
  }): Promise<{ authorizationUrl: string; state: string; pending: PendingAuthorization }> {
    if (auth?.kind !== 'oauth2_gcp' && auth?.kind !== 'oauth21_dcr') {
      throw new Error('Unsupported upstream authorization');
    }
    const { authorization, pending: prepared } =
      auth.kind === 'oauth2_gcp'
        ? this.beginGcp(auth, mcpEndpoint, scopes)
        : await this.beginDcr(mcpEndpoint, redirectUri);
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const pending: PendingAuthorization = {
      ...prepared,
      codeVerifier,
      mcpEndpoint,
      redirectUri,
    };
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: prepared.client.clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
    });
    if (prepared.resource !== null) params.set('resource', prepared.resource);
    if (scopes.length) params.set('scope', scopes.join(' '));
    if (prepared.kind === 'oauth2_gcp') {
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
    }
    for (const [key, value] of params) authorization.searchParams.set(key, value);
    return { authorizationUrl: authorization.href, state, pending };
  }

  async begin({
    userId,
    adapterId,
    ...options
  }: Parameters<UpstreamConnector['prepareAuthorization']>[0] & {
    userId: string;
    adapterId: string;
  }): Promise<{ authorizationUrl: string }> {
    const { authorizationUrl, state, pending } = await this.prepareAuthorization(options);
    const { keyId, blob } = this.vault.encrypt(userId, `oauth_state:${adapterId}`, pending);
    const now = this.now();
    this.db.transaction((tx) => {
      tx.delete(states)
        .where(and(owner(userId, adapterId), lte(states.expiresAt, now)))
        .run();
      tx.insert(states)
        .values({
          stateHash: stateHash(state),
          userId,
          adapterId,
          keyId,
          encryptedBlob: blob,
          expiresAt: now + this.stateTtlMs,
          createdAt: now,
        })
        .run();
    });

    return { authorizationUrl };
  }

  async exchangeAuthorization(
    pending: PendingAuthorization,
    { code, iss }: { code: string; iss?: string },
  ): Promise<UpstreamCredentials> {
    const gcp = pending.kind === 'oauth2_gcp';
    if ((iss !== undefined || pending.issParameterSupported === true) && iss !== pending.issuer) {
      throw new UpstreamOAuthStateError();
    }
    const params: Record<string, string> = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    };
    if (pending.resource !== null) params.resource = pending.resource;
    const response = await tokenRequest(
      this.fetch,
      pending.tokenEndpoint,
      pending.client,
      params,
      this.requestTimeoutMs,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Upstream authorization code exchange failed');
    }
    const data = await parseTokenJson(response);
    const tokens = normalizeTokenResponse(data, this.now);
    // The raw ID token, subject and email are discarded; only the fingerprint is kept.
    const fingerprint = gcp
      ? accountKeyHash(await this.verifyGoogleIdToken(data.id_token, pending.client.clientId))
      : undefined;
    const { client, tokenEndpoint, resource, mcpEndpoint } = pending;
    return {
      ...tokens,
      client,
      tokenEndpoint,
      resource,
      mcpEndpoint,
      revocationEndpoint: pending.revocationEndpoint ?? null,
      ...(fingerprint !== undefined && { accountKeyHash: fingerprint }),
      connectionId: randomBytes(16).toString('hex'),
    };
  }

  async complete({
    userId,
    adapterId,
    state,
    code,
    iss,
    onAccountChanged,
    verifyAccount,
  }: {
    userId: string;
    adapterId: string;
    state: string;
    code: string;
    iss?: string;
    /** Verifies the fresh credential before saving it. Throwing discards the credential. */
    verifyAccount?: (credentials: UpstreamCredentials) => Promise<void>;
    /**
     * Runs inside the transaction that saves the new credential, only when the account is not
     * proven to be the same (accountChanged: true). Throwing rolls the whole completion back.
     */
    onAccountChanged?: (tx: ConnectorTransaction) => void;
  }): Promise<{ accountChanged: boolean }> {
    const owned = owner(userId, adapterId);
    // Replace the browser's single-use state with a private claim during the token exchange.
    // Disconnect and other successful callbacks can invalidate that claim.
    const claim = randomBytes(32).toString('hex');
    const row = this.db.transaction((tx) => {
      const pending = tx
        .delete(states)
        .where(and(owned, eq(states.stateHash, stateHash(state))))
        .returning()
        .get();
      if (!pending || pending.expiresAt <= this.now()) return null;
      tx.insert(states)
        .values({ ...pending, stateHash: claim })
        .run();
      return pending;
    });
    if (!row) throw new UpstreamOAuthStateError();
    const claimed = and(owned, eq(states.stateHash, claim));
    try {
      const pending = this.vault.decrypt(
        userId,
        `oauth_state:${adapterId}`,
        row.keyId,
        row.encryptedBlob,
      ) as PendingAuthorization;
      const credentials = await this.exchangeAuthorization(pending, { code, iss });
      if (verifyAccount) await verifyAccount(credentials);
      const fingerprint = credentials.accountKeyHash;
      return this.db.transaction((tx) => {
        if (
          !claimUpstreamOauthState(tx, { userId, adapterId, stateHash: claim }) ||
          row.expiresAt <= this.now()
        ) {
          throw new UpstreamOAuthStateError();
        }
        let previous: UpstreamCredentials | null = null;
        try {
          previous = this.vault.loadCredentials(userId, adapterId)?.credentials ?? null;
        } catch (error) {
          if (!(error instanceof VaultDecryptionError)) throw error;
        }
        this.vault.saveCredentials(userId, adapterId, credentials, this.now());
        tx.delete(states).where(owned).run();
        // Only a verified fingerprint that matches the prior credential proves the same account.
        const accountChanged =
          fingerprint === undefined ||
          previous?.accountKeyHash === undefined ||
          previous.accountKeyHash !== fingerprint;
        if (accountChanged) onAccountChanged?.(tx);
        return { accountChanged };
      });
    } finally {
      this.db.delete(states).where(claimed).run();
    }
  }

  private async googleSigningKeys(): Promise<Record<string, unknown>[]> {
    const response = await this.fetch(upstreamUrl(GOOGLE_OAUTH.jwksUri), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamIdentityError();
    }
    const keys = asRecord(await response.json())?.keys;
    if (!Array.isArray(keys)) throw new UpstreamIdentityError();
    return keys.flatMap((key) => {
      const record = asRecord(key);
      return record ? [record] : [];
    });
  }

  /** Verifies a Google ID token from the token endpoint and returns its subject. */
  private async verifyGoogleIdToken(idToken: unknown, clientId: string): Promise<string> {
    try {
      if (typeof idToken !== 'string' || idToken.length > 16_384) throw new UpstreamIdentityError();
      const parts = idToken.split('.');
      if (parts.length !== 3) throw new UpstreamIdentityError();
      const [encodedHeader = '', encodedPayload = '', encodedSignature = ''] = parts;
      const header = asRecord(JSON.parse(base64url(encodedHeader).toString('utf8')));
      const claims = asRecord(JSON.parse(base64url(encodedPayload).toString('utf8')));
      const signature = base64url(encodedSignature);
      if (
        !header ||
        !claims ||
        header.alg !== 'RS256' ||
        typeof header.kid !== 'string' ||
        !header.kid ||
        header.crit !== undefined
      ) {
        throw new UpstreamIdentityError();
      }
      const jwk = (await this.googleSigningKeys()).find(
        (key) =>
          key.kid === header.kid &&
          key.kty === 'RSA' &&
          (key.use === undefined || key.use === 'sig') &&
          (key.alg === undefined || key.alg === 'RS256') &&
          typeof key.n === 'string' &&
          typeof key.e === 'string',
      );
      if (!jwk) throw new UpstreamIdentityError();
      const publicKey = createPublicKey({
        key: { kty: 'RSA', n: jwk.n as string, e: jwk.e as string },
        format: 'jwk',
      });
      if (
        !verify(
          'RSA-SHA256',
          Buffer.from(`${encodedHeader}.${encodedPayload}`),
          publicKey,
          signature,
        )
      ) {
        throw new UpstreamIdentityError();
      }
      const { iss, aud, azp, exp, nbf, iat, sub } = claims;
      const nowSeconds = this.now() / 1000;
      const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : null;
      const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
      if (
        typeof iss !== 'string' ||
        !GOOGLE_OAUTH.issuers.includes(iss) ||
        // Every audience must be a non-empty string, and one of them must be this client.
        !audiences ||
        !audiences.every((entry) => typeof entry === 'string' && entry) ||
        !audiences.includes(clientId) ||
        (azp !== undefined && azp !== clientId) ||
        (audiences.length > 1 && azp !== clientId) ||
        !time(exp) ||
        (exp as number) <= nowSeconds ||
        // A token that is not yet valid, or issued in the future, is never accepted.
        (nbf !== undefined && (!time(nbf) || (nbf as number) > nowSeconds + ID_TOKEN_SKEW_S)) ||
        (iat !== undefined && (!time(iat) || (iat as number) > nowSeconds + ID_TOKEN_SKEW_S)) ||
        typeof sub !== 'string' ||
        !sub ||
        sub.length > 255
      ) {
        throw new UpstreamIdentityError();
      }
      return sub;
    } catch {
      // Never expose token contents through parser or crypto error messages.
      throw new UpstreamIdentityError();
    }
  }

  async disconnect(
    userId: string,
    adapterId: string,
    {
      onDisconnect,
    }: {
      /**
       * Runs inside the transaction that deletes the credential and pending states, even when
       * the credential is missing or cannot be decrypted. Throwing rolls the disconnect back.
       * Returning false skips remote revocation after the local disconnect commits, for example
       * for a credential that is not active or has no verified account fingerprint.
       */
      onDisconnect?: (
        tx: ConnectorTransaction,
        credential: { status: string; verifiedAccount: boolean } | null,
      ) => boolean | undefined;
    } = {},
  ): Promise<{ upstreamRevoked: boolean }> {
    const snapshot = this.db.transaction((tx) => {
      let loaded: ReturnType<TokenVault['loadCredentials']> = null;
      try {
        loaded = this.vault.loadCredentials(userId, adapterId);
      } catch (error) {
        if (!(error instanceof VaultDecryptionError)) throw error;
      }
      this.vault.deleteCredentials(userId, adapterId);
      tx.delete(states).where(owner(userId, adapterId)).run();
      const revoke = onDisconnect?.(
        tx,
        loaded
          ? {
              status: loaded.status,
              verifiedAccount: loaded.credentials.accountKeyHash !== undefined,
            }
          : null,
      );
      return revoke === false ? null : (loaded?.credentials ?? null);
    });
    if (!snapshot?.revocationEndpoint) return { upstreamRevoked: false };

    const { revocationEndpoint, client, refreshToken, accessToken } = snapshot;
    if (snapshot.resource === null) {
      // Google revokes the whole grant from either token; the refresh token is the durable one.
      for (const token of [refreshToken, accessToken]) {
        if (token && (await this.revokeTokenOnly(revocationEndpoint, token))) {
          return { upstreamRevoked: true };
        }
      }
      return { upstreamRevoked: false };
    }
    const requests: Promise<boolean>[] = [];
    if (refreshToken) {
      requests.push(this.revokeToken(revocationEndpoint, client, refreshToken, 'refresh_token'));
    }
    if (accessToken) {
      requests.push(this.revokeToken(revocationEndpoint, client, accessToken, 'access_token'));
    }
    const results = await Promise.all(requests);
    return { upstreamRevoked: results.length > 0 && results.every(Boolean) };
  }

  private async revokeTokenOnly(endpoint: string, token: string): Promise<boolean> {
    try {
      const response = await this.fetch(upstreamUrl(endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.revocationTimeoutMs),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  private async revokeToken(
    endpoint: string,
    client: UpstreamClient,
    token: string,
    hint: string,
  ): Promise<boolean> {
    try {
      const response = await tokenRequest(
        this.fetch,
        endpoint,
        client,
        { token, token_type_hint: hint },
        this.revocationTimeoutMs,
      );
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }
}
