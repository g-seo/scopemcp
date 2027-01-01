export type ActionType = 'read' | 'write';

export type JsonObject = Record<string, unknown>;

/** One approved scope entry of a work session. */
export interface ScopeRule {
  id: string;
  sessionId: string;
  adapterId: string;
  /** For example 'hierarchy', 'container' or 'filter'. */
  selectorType: string;
  /** Validated against `AdapterManifest.selectorSchema` before it is stored. */
  selector: JsonObject;
  /** The MVP only grants ['read']. */
  actions: ActionType[];
  /** For the UI only. Never use it to decide access. */
  displayLabel: string;
}

export interface UpstreamToolSpec {
  /** Tool name on the upstream MCP server, for example 'notion-fetch'. */
  upstreamName: string;
  action: ActionType;
}

export interface ExposedToolSpec {
  /** Namespaced as '<adapter>_<tool>', for example 'notion_fetch'. */
  name: string;
  description: string;
  action: ActionType;
  /** JSON Schema of the tool arguments. */
  inputSchema: JsonObject;
  /** Every entry must also be listed in `AdapterManifest.upstreamAllowlist`. */
  requiredUpstreamTools: string[];
}

export interface AdapterManifest {
  id: string;
  displayName: string;
  upstreamEndpoint: string;
  authSpec: {
    kind: 'oauth21_dcr' | 'oauth2_gcp';
    scopes: string[];
  };
  /** JSON Schema that validates selectors and drives the scope picker in the web UI. */
  selectorSchema: JsonObject;
  exposedTools: ExposedToolSpec[];
  /** The only upstream tools the core transport lets this adapter call. */
  upstreamAllowlist: UpstreamToolSpec[];
}

/**
 * The adapter's only way to reach the upstream service. The core injects it, so an adapter
 * never sees an OAuth token and cannot call a tool outside its allowlist.
 */
export interface ScopedUpstreamInvoker {
  invoke(upstreamToolName: string, args: JsonObject): Promise<unknown>;
}

/** A node in the scope picker tree. */
export interface ScopeNode {
  resourceId: string;
  resourceType: string;
  /** For the UI only. Never use it to decide access. */
  title: string;
  hasChildren: boolean;
}

/**
 * Opaque references, such as attachment URIs, that earlier allowed calls returned in this session.
 * The methods are async so that an adapter can move to a separate process without changes.
 */
export interface SessionCapabilityBag {
  has(ref: string): Promise<boolean>;
  grant(ref: string): Promise<void>;
}

export interface ExecuteToolParams {
  toolName: string;
  args: JsonObject;
  /** Rules of the current session for this adapter only. */
  rules: ScopeRule[];
  allowedActions: ActionType[];
  upstream: ScopedUpstreamInvoker;
  sessionCaps: SessionCapabilityBag;
}

interface OutcomeBase {
  /** Written to the audit log. The core does not return it to the client on DENY. */
  reasonCode: string;
  /** Normalized resource ID for the audit log. */
  targetId?: string | null;
}

/** A denied outcome has no payload, so an adapter cannot attach content to a refusal. */
export type AdapterToolOutcome =
  | (OutcomeBase & { decision: 'ALLOW'; sanitizedPayload: unknown })
  | (OutcomeBase & { decision: 'DENY'; sanitizedPayload?: never });

export interface ScopeAdapter {
  readonly manifest: AdapterManifest;

  /** Lists a resource and its direct children for the scope picker in the web UI. */
  browseScope(
    upstream: ScopedUpstreamInvoker,
    input: JsonObject,
  ): Promise<{ root: ScopeNode; children: ScopeNode[] }>;

  /** Searches titles for the authenticated web scope picker. */
  searchScope?(
    upstream: ScopedUpstreamInvoker,
    input: JsonObject,
  ): Promise<{ results: ScopeNode[] }>;

  /**
   * Runs one exposed tool. The adapter must verify each resource against `rules` with live
   * upstream data and remove out-of-scope content. If it cannot prove access, it must deny.
   */
  executeTool(params: ExecuteToolParams): Promise<AdapterToolOutcome>;
}
