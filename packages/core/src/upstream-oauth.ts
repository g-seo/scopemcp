import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { upstreamOauthStates as states } from './db/schema.js';
import { asRecord, readTokenResponse, tokenRequest, upstreamUrl } from './upstream-http.js';
import { type TokenVault, type UpstreamClient, VaultDecryptionError } from './vault.js';

export class UpstreamOAuthStateError extends Error {
  constructor() {
    super('Invalid upstream OAuth state');
  }
}

interface PendingAuthorization {
  codeVerifier: string;
  client: UpstreamClient;
  tokenEndpoint: string;
  revocationEndpoint?: string | null;
  issuer: string;
  issParameterSupported?: boolean;
  resource: string;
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

  async begin({
    userId,
    adapterId,
    mcpEndpoint,
    redirectUri,
    scopes,
  }: {
    userId: string;
    adapterId: string;
    mcpEndpoint: string;
    redirectUri: string;
    scopes: readonly string[];
  }): Promise<{ authorizationUrl: string }> {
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
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const pending: PendingAuthorization = {
      codeVerifier,
      client,
      tokenEndpoint,
      revocationEndpoint,
      issuer,
      issParameterSupported: metadata.authorization_response_iss_parameter_supported === true,
      resource,
      mcpEndpoint,
      redirectUri,
    };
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

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource,
    });
    if (scopes.length) params.set('scope', scopes.join(' '));
    for (const [key, value] of params) authorization.searchParams.set(key, value);
    return { authorizationUrl: authorization.href };
  }

  async complete({
    userId,
    adapterId,
    state,
    code,
    iss,
  }: {
    userId: string;
    adapterId: string;
    state: string;
    code: string;
    iss?: string;
  }): Promise<void> {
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
      if ((iss !== undefined || pending.issParameterSupported === true) && iss !== pending.issuer) {
        throw new UpstreamOAuthStateError();
      }
      const response = await tokenRequest(
        this.fetch,
        pending.tokenEndpoint,
        pending.client,
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
          resource: pending.resource,
        },
        this.requestTimeoutMs,
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Upstream authorization code exchange failed');
      }
      const tokens = await readTokenResponse(response, this.now);
      this.db.transaction((tx) => {
        if (!tx.delete(states).where(claimed).run().changes || row.expiresAt <= this.now()) {
          throw new UpstreamOAuthStateError();
        }
        const { client, tokenEndpoint, resource, mcpEndpoint } = pending;
        this.vault.saveCredentials(
          userId,
          adapterId,
          {
            ...tokens,
            client,
            tokenEndpoint,
            resource,
            mcpEndpoint,
            revocationEndpoint: pending.revocationEndpoint ?? null,
          },
          this.now(),
        );
        tx.delete(states).where(owned).run();
      });
    } finally {
      this.db.delete(states).where(claimed).run();
    }
  }

  async disconnect(userId: string, adapterId: string): Promise<{ upstreamRevoked: boolean }> {
    const snapshot = this.db.transaction((tx) => {
      let credentials = null;
      try {
        credentials = this.vault.loadCredentials(userId, adapterId)?.credentials ?? null;
      } catch (error) {
        if (!(error instanceof VaultDecryptionError)) throw error;
      }
      this.vault.deleteCredentials(userId, adapterId);
      tx.delete(states).where(owner(userId, adapterId)).run();
      return credentials;
    });
    if (!snapshot?.revocationEndpoint) return { upstreamRevoked: false };

    const { revocationEndpoint, client, refreshToken, accessToken } = snapshot;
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
