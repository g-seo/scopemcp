// Shared between better-sqlite3 and workerd. Use the exact 0000–0002 columns.
export const LEGACY_USER_ID = 'legacy-owner';
export const LEGACY_WEB_TOKEN = 'legacy-web-token';
export const LEGACY_WEB_TOKEN_HASH =
  '869fcfe83f0d74963de1858ea83aa7eaaf8931a33a32ffa41138da1fe91bec18';
export const LEGACY_CREATED_AT = 1700000000000;
const expiry = 4102444800000;

export const legacyOwnedTables = [
  'web_ui_sessions',
  'oauth_clients',
  'oauth_authorization_codes',
  'oauth_tokens',
  'upstream_credentials',
  'work_sessions',
  'bind_tickets',
  'session_scope_rules',
  'approval_requests',
  'audit_logs',
  'upstream_oauth_states',
] as const;

export const legacyOwnerStatements = [
  `INSERT INTO users VALUES ('${LEGACY_USER_ID}', 'legacy@example.com', 'legacy-password-hash', ${LEGACY_CREATED_AT})`,
  `INSERT INTO web_ui_sessions VALUES ('${LEGACY_WEB_TOKEN_HASH}', '${LEGACY_USER_ID}', 'old-csrf', ${expiry})`,
  `INSERT INTO oauth_clients VALUES ('old-client', NULL, 'Legacy connector', '["https://claude.ai/api/mcp/auth_callback"]', 'none', ${LEGACY_CREATED_AT})`,
  `INSERT INTO oauth_authorization_codes VALUES ('old-code', 'old-client', '${LEGACY_USER_ID}', 'https://claude.ai/api/mcp/auth_callback', 'old-challenge', 'https://gateway.example/mcp', 'mcp', 'old-family', NULL, ${expiry}, ${LEGACY_CREATED_AT})`,
  `INSERT INTO oauth_tokens VALUES ('old-token', 'access', 'old-family', 'old-client', '${LEGACY_USER_ID}', 'https://gateway.example/mcp', 'mcp', NULL, ${expiry})`,
  `INSERT INTO upstream_credentials VALUES ('${LEGACY_USER_ID}', 'gdrive', 'old-key', 'old-blob', 'active', ${LEGACY_CREATED_AT})`,
  `INSERT INTO work_sessions (id, user_id, label, binding_kind, external_key, created_at, updated_at)
    VALUES ('old-session', '${LEGACY_USER_ID}', 'Legacy session', 'anthropic_session', 'old-conversation', ${LEGACY_CREATED_AT}, ${LEGACY_CREATED_AT})`,
  `INSERT INTO bind_tickets VALUES ('old-ticket', '${LEGACY_USER_ID}', 'anthropic_session', 'old-conversation', NULL, ${expiry})`,
  `INSERT INTO session_scope_rules VALUES ('old-rule', '${LEGACY_USER_ID}', 'old-session', 'notion', 'hierarchy', '{}', '["read"]', 'Legacy rule', 'initial_bind', ${LEGACY_CREATED_AT})`,
  `INSERT INTO approval_requests VALUES ('old-approval', '${LEGACY_USER_ID}', 'old-session', 'notion', 'scope_expansion', '{}', 'Legacy request', 'old-nonce', 'PENDING', ${LEGACY_CREATED_AT}, NULL, ${expiry})`,
  `INSERT INTO audit_logs (ts, user_id, session_id, adapter_id, tool, action, decision, reason_code)
    VALUES (${LEGACY_CREATED_AT}, '${LEGACY_USER_ID}', 'old-session', 'notion', 'notion_fetch', 'read', 'ALLOW', 'LEGACY')`,
  `INSERT INTO upstream_oauth_states VALUES ('old-state', '${LEGACY_USER_ID}', 'notion', 'old-key', 'old-blob', ${expiry}, ${LEGACY_CREATED_AT})`,
];
