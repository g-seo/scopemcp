import type { UpstreamClient, UpstreamCredentials } from './vault.js';

export function upstreamUrl(value: unknown): URL {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (
    !url ||
    url.username ||
    url.password ||
    url.href.includes('#') ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('Invalid upstream URL');
  }
  return url;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export async function tokenRequest(
  fetch: typeof globalThis.fetch,
  endpoint: string,
  client: UpstreamClient,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<Response> {
  const body = new URLSearchParams(params);
  const headers = new Headers({ Accept: 'application/json' });
  if (client.authMethod === 'client_secret_basic') {
    const encode = (value: string) =>
      new URLSearchParams({ value }).toString().slice('value='.length);
    const auth = `${encode(client.clientId)}:${encode(client.clientSecret ?? '')}`;
    headers.set('Authorization', `Basic ${Buffer.from(auth).toString('base64')}`);
  } else {
    body.set('client_id', client.clientId);
    if (client.authMethod === 'client_secret_post')
      body.set('client_secret', client.clientSecret ?? '');
  }
  return fetch(upstreamUrl(endpoint), {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export type TokenFields = Pick<
  UpstreamCredentials,
  'accessToken' | 'refreshToken' | 'scope' | 'expiresAt'
>;

/** Parses a token endpoint body without interpreting it, so callers can read extra fields. */
export async function parseTokenJson(response: Response): Promise<Record<string, unknown>> {
  const data = asRecord(await response.json());
  if (!data) throw new Error('Invalid upstream token response');
  return data;
}

export function normalizeTokenResponse(
  data: Record<string, unknown> | undefined,
  now: () => number,
  previous?: Pick<UpstreamCredentials, 'refreshToken' | 'scope'>,
): TokenFields {
  if (
    !data ||
    typeof data.access_token !== 'string' ||
    !/^[\x21-\x7E]+$/.test(data.access_token) ||
    typeof data.token_type !== 'string' ||
    data.token_type.toLowerCase() !== 'bearer' ||
    (data.refresh_token !== undefined &&
      (typeof data.refresh_token !== 'string' || !data.refresh_token)) ||
    (data.scope !== undefined && typeof data.scope !== 'string') ||
    (data.expires_in !== undefined &&
      (typeof data.expires_in !== 'number' ||
        !Number.isFinite(data.expires_in * 1000) ||
        data.expires_in < 0))
  ) {
    throw new Error('Invalid upstream token response');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? previous?.refreshToken ?? null,
    scope: data.scope ?? previous?.scope ?? null,
    expiresAt: data.expires_in === undefined ? null : now() + data.expires_in * 1000,
  };
}

export async function readTokenResponse(
  response: Response,
  now: () => number,
  previous?: Pick<UpstreamCredentials, 'refreshToken' | 'scope'>,
): Promise<TokenFields> {
  return normalizeTokenResponse(asRecord(await response.json()), now, previous);
}
