import { desc, sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// All timestamps are Unix epoch milliseconds.
// Every user-owned table carries user_id, even though the MVP serves a single user.

// --- Users and web UI sessions (control plane) ---

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').unique(),
  passwordHash: text('password_hash'),
  notionUserIdHash: text('notion_user_id_hash').unique(),
  createdAt: integer('created_at').notNull(),
});

// Sign-in can start before there is a user row.
export const signInStates = sqliteTable(
  'sign_in_states',
  {
    stateHash: text('state_hash').primaryKey(),
    browserHash: text('browser_hash').notNull(),
    keyId: text('key_id').notNull(),
    encryptedBlob: text('encrypted_blob').notNull(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_sign_in_states_expires').on(t.expiresAt)],
);

export const setupCodeFailures = sqliteTable('setup_code_failures', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  failedAt: integer('failed_at').notNull(),
});

const userId = () =>
  text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' });

export const webUiSessions = sqliteTable('web_ui_sessions', {
  sessionHash: text('session_hash').primaryKey(),
  userId: userId(),
  csrfSecret: text('csrf_secret').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

// --- OAuth 2.1 server for MCP clients (data plane) ---

export const oauthClients = sqliteTable('oauth_clients', {
  clientId: text('client_id').primaryKey(),
  clientSecretHash: text('client_secret_hash'),
  clientName: text('client_name').notNull(),
  redirectUris: text('redirect_uris_json', { mode: 'json' }).$type<string[]>().notNull(),
  authMethod: text('auth_method').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const oauthAuthorizationCodes = sqliteTable('oauth_authorization_codes', {
  codeHash: text('code_hash').primaryKey(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
  userId: userId(),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  resource: text('resource').notNull(),
  scope: text('scope').notNull(),
  familyId: text('family_id').notNull(),
  usedAt: integer('used_at'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const oauthTokens = sqliteTable(
  'oauth_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    tokenType: text('token_type', { enum: ['access', 'refresh'] }).notNull(),
    /** Reuse of a rotated refresh token revokes the whole family. */
    familyId: text('family_id').notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    userId: userId(),
    /** RFC 8707 audience. */
    resource: text('resource').notNull(),
    scope: text('scope').notNull(),
    revokedAt: integer('revoked_at'),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('idx_oauth_tokens_family').on(t.familyId)],
);

// --- Encrypted upstream token vault ---

export const upstreamCredentials = sqliteTable(
  'upstream_credentials',
  {
    userId: userId(),
    adapterId: text('adapter_id').notNull(),
    /** Identifies the master key, for key rotation. */
    keyId: text('key_id').notNull(),
    /** JSON: {v, alg, key_id, iv, tag, data}. Never store a plaintext token here. */
    encryptedBlob: text('encrypted_blob').notNull(),
    status: text('status', { enum: ['active', 'reauth_required'] }).notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.adapterId] })],
);

// --- Work sessions, one per client conversation ---

const bindingKind = () =>
  text('binding_kind', {
    enum: ['anthropic_session', 'openai_session', 'profile_url', 'signed_token'],
  }).notNull();

export const workSessions = sqliteTable(
  'work_sessions',
  {
    id: text('id').primaryKey(),
    userId: userId(),
    label: text('label').notNull(),
    bindingKind: bindingKind(),
    externalKey: text('external_key'),
    status: text('status').notNull().default('active'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('uq_work_sessions_binding').on(t.userId, t.bindingKind, t.externalKey)],
);

const sessionId = () =>
  text('session_id')
    .notNull()
    .references(() => workSessions.id, { onDelete: 'cascade' });

export const bindTickets = sqliteTable('bind_tickets', {
  ticketHash: text('ticket_hash').primaryKey(),
  userId: userId(),
  bindingKind: bindingKind(),
  externalKey: text('external_key').notNull(),
  usedAt: integer('used_at'),
  expiresAt: integer('expires_at').notNull(),
});

// --- Access rules and approvals ---

export const sessionScopeRules = sqliteTable(
  'session_scope_rules',
  {
    id: text('id').primaryKey(),
    userId: userId(),
    sessionId: sessionId(),
    adapterId: text('adapter_id').notNull(),
    selectorType: text('selector_type').notNull(),
    selector: text('selector_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    actions: text('actions_json', { mode: 'json' }).$type<Array<'read' | 'write'>>().notNull(),
    /** For the UI only. Never use it to decide access. */
    displayLabel: text('display_label').notNull(),
    addedVia: text('added_via', {
      enum: ['initial_bind', 'ui_edit', 'expansion_approval'],
    }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_rules_session_adapter').on(t.sessionId, t.adapterId)],
);

export const approvalRequests = sqliteTable('approval_requests', {
  id: text('id').primaryKey(),
  userId: userId(),
  sessionId: sessionId(),
  adapterId: text('adapter_id').notNull(),
  kind: text('kind', { enum: ['scope_expansion', 'write_action'] }).notNull(),
  payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  reason: text('reason').notNull(),
  /** For the web UI only. Never include it in an MCP response. */
  csrfNonce: text('csrf_nonce').notNull(),
  status: text('status', { enum: ['PENDING', 'APPROVED', 'DENIED', 'EXPIRED'] }).notNull(),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
  expiresAt: integer('expires_at').notNull(),
});

// --- Audit log: metadata only. Never store content, titles, snippets or tokens. ---
// It has no foreign keys, so entries survive the deletion of a user or a session.

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ts: integer('ts').notNull(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id'),
    /** An adapter ID, or 'gateway'. */
    adapterId: text('adapter_id').notNull(),
    tool: text('tool').notNull(),
    action: text('action', { enum: ['read', 'write', 'admin'] }).notNull(),
    targetId: text('target_id'),
    decision: text('decision', {
      enum: ['ALLOW', 'DENY', 'PENDING', 'APPROVED', 'REVOKED'],
    }).notNull(),
    reasonCode: text('reason_code').notNull(),
    latencyMs: integer('latency_ms'),
  },
  (t) => [
    index('idx_audit_user_ts').on(t.userId, desc(t.ts)),
    index('idx_audit_session_ts').on(t.sessionId, desc(t.ts)),
  ],
);

export const upstreamOauthStates = sqliteTable(
  'upstream_oauth_states',
  {
    stateHash: text('state_hash').primaryKey(),
    userId: userId(),
    adapterId: text('adapter_id').notNull(),
    keyId: text('key_id').notNull(),
    encryptedBlob: text('encrypted_blob').notNull(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_upstream_oauth_states_user').on(t.userId, t.adapterId)],
);

// A generation survives deletion so calls that started before clear cannot restore grants.
export const sessionCapGenerations = sqliteTable('session_cap_generations', {
  sessionId: text('session_id').primaryKey(),
  generation: integer('generation').notNull(),
});

export const sessionCapabilities = sqliteTable(
  'session_capabilities',
  {
    sessionId: text('session_id').notNull(),
    generation: integer('generation').notNull(),
    refHash: text('ref_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.refHash] })],
);

export const transportSessions = sqliteTable(
  'transport_sessions',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    userId: userId(),
    clientId: text('client_id').notNull(),
    transportHash: text('transport_hash').notNull(),
    // Keep hopping protection even after the signed session is deleted.
    sessionId: text('session_id').notNull(),
  },
  (t) => [
    uniqueIndex('uq_transport_sessions_key').on(t.userId, t.clientId, t.transportHash),
    index('idx_transport_sessions_user_seq').on(t.userId, t.seq),
  ],
);

/**
 * Records the first authenticated MCP tools/list or tools/call per owner.
 * The client ID is historical evidence of OAuth registration, so deleting the client
 * does not undo the milestone. Deleting the owner cascades to their milestones.
 */
export const onboardingMilestones = sqliteTable(
  'onboarding_milestones',
  {
    userId: userId(),
    milestone: text('milestone', { enum: ['tools_list', 'tools_call'] }).notNull(),
    clientId: text('client_id').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.milestone] })],
);

// Workers origin pinned at first setup when PUBLIC_BASE_URL is unset (Decision #8).
export const instanceSettings = sqliteTable(
  'instance_settings',
  {
    id: integer('id').primaryKey(),
    publicOrigin: text('public_origin').notNull(),
    pinnedAt: integer('pinned_at').notNull(),
  },
  (t) => [check('instance_settings_singleton', sql`${t.id} = 1`)],
);
