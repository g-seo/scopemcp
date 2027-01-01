import type {
  ActionType,
  JsonObject,
  ScopeAdapter,
  ScopedUpstreamInvoker,
} from '@scopemcp/adapter-sdk';
import { asRecord, readTokenResponse, tokenRequest, upstreamUrl } from './upstream-http.js';
import { type TokenVault, type UpstreamCredentials, VaultDecryptionError } from './vault.js';

type UpstreamErrorCode =
  | 'TOOL_NOT_ALLOWED'
  | 'NOT_CONNECTED'
  | 'ACCOUNT_CHANGED'
  | 'REAUTH_REQUIRED'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_ERROR';

export class UpstreamAccessError extends Error {
  constructor(readonly code: UpstreamErrorCode) {
    super(code);
  }
}

/**
 * Binds one execution (a tool call, a browse or a verification batch) to the upstream account
 * that was connected when it started (D7). Created only by UpstreamTransport.pinAccount.
 */
export interface UpstreamAccountPin {
  readonly userId: string;
  readonly adapterId: string;
  /** Verified, opaque account fingerprint of the credential the execution started with. */
  readonly accountKeyHash: string;
  /**
   * Reloads the stored credential and throws UpstreamAccessError unless it is still active and
   * belongs to the pinned account. A missing or changed identity always fails closed.
   */
  assert(): void;
}

export interface UpstreamToolTransport {
  callTool(req: {
    userId: string;
    adapterId: string;
    upstreamToolName: string;
    args: JsonObject;
    /** When given, every credential use must belong to the pinned account. */
    pin?: UpstreamAccountPin;
  }): Promise<unknown>;
}

interface InvokerOptions {
  adapter: ScopeAdapter;
  userId: string;
  allowedActions: readonly ActionType[];
  pin?: UpstreamAccountPin;
}

export function createScopedUpstreamInvoker({
  adapter,
  userId,
  allowedActions,
  transport,
  pin,
}: InvokerOptions & { transport: UpstreamToolTransport }): ScopedUpstreamInvoker {
  const actions = new Set(allowedActions);
  return {
    async invoke(name, args) {
      const spec =
        typeof name === 'string' &&
        adapter.manifest.upstreamAllowlist.find((tool) => tool.upstreamName === name);
      if (
        !spec ||
        !actions.has(spec.action) ||
        !args ||
        typeof args !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args))
      ) {
        throw new UpstreamAccessError('TOOL_NOT_ALLOWED');
      }
      return transport.callTool({
        userId,
        adapterId: adapter.manifest.id,
        upstreamToolName: name,
        args,
        ...(pin === undefined ? {} : { pin }),
      });
    },
  };
}

type LoadedCredentials = NonNullable<ReturnType<TokenVault['loadCredentials']>>;
type ExtraHeaders = readonly (readonly [name: string, value: string])[];

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[\x20-\x7E]*$/;
/** Protocol, auth and framing headers that per-adapter extras must never replace. */
const PROTECTED_HEADERS = new Set([
  'authorization',
  'content-type',
  'accept',
  'mcp-protocol-version',
  'mcp-session-id',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'cookie',
  'proxy-authorization',
]);

/** Validates and copies per-adapter extra MCP headers, such as Google's x-goog-user-project. */
function validateExtraHeaders(
  input: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ReadonlyMap<string, ExtraHeaders> {
  const result = new Map<string, ExtraHeaders>();
  if (!input || typeof input !== 'object') throw new Error('Invalid upstream extra headers');
  for (const [adapterId, headers] of Object.entries(input)) {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
      throw new Error('Invalid upstream extra headers');
    }
    const seen = new Set<string>();
    const entries: (readonly [string, string])[] = [];
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      if (
        typeof value !== 'string' ||
        !HEADER_NAME.test(name) ||
        !HEADER_VALUE.test(value) ||
        value.trim() !== value ||
        !value ||
        PROTECTED_HEADERS.has(lower) ||
        seen.has(lower)
      ) {
        throw new Error('Invalid upstream extra header');
      }
      seen.add(lower);
      entries.push(Object.freeze([name, value] as const));
    }
    result.set(adapterId, Object.freeze(entries));
  }
  return result;
}
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];

async function readEventStream(body: ReadableStream<Uint8Array>, id: number): Promise<unknown> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line === '' && data.length) {
          const message: unknown = JSON.parse(data.join('\n'));
          if (asRecord(message)?.id === id) return message;
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        newline = buffer.indexOf('\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new UpstreamAccessError('UPSTREAM_ERROR');
}

async function rpcResult(response: Response, id: number): Promise<unknown> {
  try {
    const type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    const message = asRecord(
      type === 'text/event-stream' && response.body
        ? await readEventStream(response.body, id)
        : await response.json(),
    );
    if (
      message?.jsonrpc === '2.0' &&
      message.id === id &&
      !Object.hasOwn(message, 'error') &&
      Object.hasOwn(message, 'result')
    ) {
      return message.result;
    }
  } catch {
    // Expose only the normalized error, even when a parser includes response text.
  }
  throw new UpstreamAccessError('UPSTREAM_ERROR');
}

export class UpstreamTransport implements UpstreamToolTransport {
  readonly #inflight = new Map<string, Promise<LoadedCredentials>>();
  /** Issued pins and the OAuth connection each one was created from. */
  readonly #pins = new WeakMap<UpstreamAccountPin, string | undefined>();
  private readonly vault: TokenVault;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly refreshSkewMs: number;
  private readonly requestTimeoutMs: number;
  readonly #extraHeaders: ReadonlyMap<string, ExtraHeaders>;

  constructor({
    vault,
    fetch = globalThis.fetch,
    now = Date.now,
    refreshSkewMs = 60_000,
    requestTimeoutMs = 15_000,
    extraHeadersByAdapter = {},
  }: {
    vault: TokenVault;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    refreshSkewMs?: number;
    requestTimeoutMs?: number;
    /** Extra headers sent only on that adapter's MCP requests, never on OAuth requests. */
    extraHeadersByAdapter?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  }) {
    this.#extraHeaders = validateExtraHeaders(extraHeadersByAdapter);
    this.vault = vault;
    this.fetch = fetch;
    this.now = now;
    this.refreshSkewMs = refreshSkewMs;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  scopedInvoker(options: InvokerOptions): ScopedUpstreamInvoker {
    return createScopedUpstreamInvoker({ ...options, transport: this });
  }

  /**
   * Pins the user's currently active credential by its verified account fingerprint. Throws
   * UpstreamAccessError when there is no active credential or it has no verified fingerprint,
   * so a missing fingerprint can never establish account continuity.
   */
  pinAccount(userId: string, adapterId: string): UpstreamAccountPin {
    const { accountKeyHash, connectionId } = this.loadActive(userId, adapterId).credentials;
    if (accountKeyHash === undefined) throw new UpstreamAccessError('REAUTH_REQUIRED');
    const pin: UpstreamAccountPin = Object.freeze({
      userId,
      adapterId,
      accountKeyHash,
      assert: () => {
        this.matchPin(pin, this.loadActive(userId, adapterId));
      },
    });
    this.#pins.set(pin, connectionId);
    return pin;
  }

  /**
   * Fails closed unless the loaded credential belongs to the pinned account and the same OAuth
   * connection. A reconnect in between, even back to the same account, invalidated the grants
   * the execution started with.
   */
  private matchPin(pin: UpstreamAccountPin | undefined, stored: LoadedCredentials): void {
    if (pin === undefined) return;
    const { accountKeyHash, connectionId } = stored.credentials;
    if (accountKeyHash !== pin.accountKeyHash || connectionId !== this.#pins.get(pin)) {
      throw new UpstreamAccessError('ACCOUNT_CHANGED');
    }
  }

  private loadActive(userId: string, adapterId: string): LoadedCredentials {
    let stored: ReturnType<TokenVault['loadCredentials']>;
    try {
      stored = this.vault.loadCredentials(userId, adapterId);
    } catch (error) {
      if (!(error instanceof VaultDecryptionError))
        throw new UpstreamAccessError('UPSTREAM_UNAVAILABLE');
      this.vault.markReauthRequired(userId, adapterId, this.now());
      throw new UpstreamAccessError('REAUTH_REQUIRED');
    }
    if (!stored) throw new UpstreamAccessError('NOT_CONNECTED');
    if (stored.status !== 'active') throw new UpstreamAccessError('REAUTH_REQUIRED');
    return stored;
  }

  private refresh(
    userId: string,
    adapterId: string,
    failedVersion: string,
    pin: UpstreamAccountPin | undefined,
  ): Promise<LoadedCredentials> {
    // Pinned executions never share a refresh with another account's flight.
    const key = JSON.stringify([userId, adapterId, pin?.accountKeyHash ?? null]);
    const pending = this.#inflight.get(key);
    if (pending) return pending;

    const flight = Promise.resolve()
      .then(() => this.refreshCredentials(userId, adapterId, failedVersion, pin))
      .finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, flight);
    return flight;
  }

  private async refreshCredentials(
    userId: string,
    adapterId: string,
    failedVersion: string,
    pin: UpstreamAccountPin | undefined,
  ): Promise<LoadedCredentials> {
    const current = this.loadActive(userId, adapterId);
    this.matchPin(pin, current);
    const { credentials, version } = current;
    if (
      version !== failedVersion &&
      (credentials.expiresAt === null || credentials.expiresAt > this.now())
    ) {
      return current;
    }
    const reauth = () => {
      this.vault.markReauthRequired(userId, adapterId, this.now(), version);
      return new UpstreamAccessError('REAUTH_REQUIRED');
    };
    if (!credentials.refreshToken) throw reauth();

    let response: Response;
    try {
      const params: Record<string, string> = {
        grant_type: 'refresh_token',
        refresh_token: credentials.refreshToken,
      };
      if (credentials.resource !== null) params.resource = credentials.resource;
      response = await tokenRequest(
        this.fetch,
        credentials.tokenEndpoint,
        credentials.client,
        params,
        this.requestTimeoutMs,
      );
    } catch {
      throw new UpstreamAccessError('UPSTREAM_UNAVAILABLE');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 400 || response.status === 401) throw reauth();
      throw new UpstreamAccessError('UPSTREAM_UNAVAILABLE');
    }

    let refreshed: Awaited<ReturnType<typeof readTokenResponse>>;
    try {
      refreshed = await readTokenResponse(response, this.now, credentials);
    } catch {
      throw reauth();
    }
    if (
      !this.vault.replaceCredentials(
        userId,
        adapterId,
        { ...credentials, ...refreshed },
        this.now(),
        version,
      )
    ) {
      throw new UpstreamAccessError('NOT_CONNECTED');
    }
    const loaded = this.loadActive(userId, adapterId);
    this.matchPin(pin, loaded);
    return loaded;
  }

  async callTool({
    userId,
    adapterId,
    upstreamToolName,
    args,
    pin,
  }: Parameters<UpstreamToolTransport['callTool']>[0]): Promise<unknown> {
    if (
      pin !== undefined &&
      (!this.#pins.has(pin) || pin.userId !== userId || pin.adapterId !== adapterId)
    ) {
      throw new UpstreamAccessError('TOOL_NOT_ALLOWED');
    }
    let stored = this.loadActive(userId, adapterId);
    this.matchPin(pin, stored);
    const { expiresAt } = stored.credentials;
    if (expiresAt !== null && expiresAt - this.refreshSkewMs <= this.now()) {
      stored = await this.refresh(userId, adapterId, stored.version, pin);
    }
    const result = await this.mcpRequest(stored.credentials, adapterId, upstreamToolName, args);
    // The account may have changed while the request was in flight.
    if (result !== null) {
      pin?.assert();
      return result.value;
    }

    pin?.assert();
    stored = await this.refresh(userId, adapterId, stored.version, pin);
    const retry = await this.mcpRequest(stored.credentials, adapterId, upstreamToolName, args);
    if (retry !== null) {
      pin?.assert();
      return retry.value;
    }

    this.vault.markReauthRequired(userId, adapterId, this.now(), stored.version);
    throw new UpstreamAccessError('REAUTH_REQUIRED');
  }

  // Server-internal identity verification. The scoped model tool invoker never uses this
  // method, which accepts fresh credentials and does not consult the adapter allowlist.
  async callToolWithCredentials(
    credentials: UpstreamCredentials,
    adapterId: string,
    name: string,
    args: JsonObject,
  ): Promise<unknown> {
    const result = await this.mcpRequest(credentials, adapterId, name, args);
    if (result === null) throw new UpstreamAccessError('REAUTH_REQUIRED');
    return result.value;
  }

  private async mcpRequest(
    credentials: UpstreamCredentials,
    adapterId: string,
    name: string,
    args: JsonObject,
  ): Promise<{ value: unknown } | null> {
    const headers = new Headers(
      this.#extraHeaders.get(adapterId) as [string, string][] | undefined,
    );
    headers.set('Authorization', `Bearer ${credentials.accessToken}`);
    headers.set('Accept', 'application/json, text/event-stream');
    headers.set('Content-Type', 'application/json');
    const post = async (message: Record<string, unknown>) => {
      let response: Response;
      try {
        response = await this.fetch(upstreamUrl(credentials.mcpEndpoint), {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', ...message }),
          redirect: 'error',
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch {
        throw new UpstreamAccessError('UPSTREAM_UNAVAILABLE');
      }
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) return null;
      throw new UpstreamAccessError(
        response.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_ERROR',
      );
    };

    const init = await post({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'scopemcp', version: '0.0.0' },
      },
    });
    if (!init) return null;
    const version = asRecord(await rpcResult(init, 1))?.protocolVersion;
    if (typeof version !== 'string' || !protocolVersions.includes(version))
      throw new UpstreamAccessError('UPSTREAM_ERROR');
    headers.set('MCP-Protocol-Version', version);
    const sessionId = init.headers.get('Mcp-Session-Id');
    if (sessionId) headers.set('Mcp-Session-Id', sessionId);

    const notification = await post({ method: 'notifications/initialized' });
    if (!notification) return null;
    await notification.body?.cancel();
    const call = await post({ id: 2, method: 'tools/call', params: { name, arguments: args } });
    if (!call) return null;
    const value = asRecord(await rpcResult(call, 2));
    if (!value || value.isError === true) throw new UpstreamAccessError('UPSTREAM_ERROR');
    return { value };
  }
}
