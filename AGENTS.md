# AGENTS.md

Instructions for coding agents and contributors working in this repository.

## Decisions

These security decisions are approved. Do not weaken them without a new, explicit decision.

### 1. Audit target IDs need upstream evidence, not a regex (#29)

`writeAuditLog` must never decide that a non-UUID target, such as a Google Drive ID, is a real
resource ID by its shape or length alone. A random bearer token and a Drive ID can both match
`^[A-Za-z0-9_-]{10,128}$`, so syntax proves nothing.

- UUIDs stay verbatim and null targets stay null.
- A non-UUID target is stored verbatim only when the caller passes `targetIdVerified: true`
  backed by evidence: on a live `ALLOW`, `runAdapterTool` requires that a successful upstream
  response named that exact ID during the same call; on `REVOKED`, the server requires live
  upstream metadata (`get_file_metadata`) confirming the ID while the adapter is configured and
  active.
- Even when verified, known token formats are never stored verbatim (the `root` alias, `scp_`,
  `smcp_at_`/`smcp_rt_`/`smcp_cs_`, `ya29`, `1//`, JWTs and base64url-encoded JSON segments, long
  hexadecimal strings), nor are IDs shorter than 10 characters.
- Everything else (`PENDING`, `DENY`, `APPROVED`, unverifiable or pre-existing targets) is hashed
  as `<adapterId>:sha256:<16hex>`.

### 2. Drive IDs are case-sensitive and `root` is never a rule (#29, #30)

Never lowercase a non-UUID `resourceId`, and never store the literal `root` alias as a Google
Drive scope rule.

- Google Drive IDs are case-sensitive: `AbC` and `abc` are different resources. Only Notion IDs
  (UUIDs) are normalized to lowercase.
- `root` is an alias for the current account's My Drive, not a stable resource. Rule parsing
  rejects it. Only `browseScope` may resolve `root` (and My Drive URLs) to the concrete folder ID
  returned by live upstream metadata, and that concrete ID is what a rule stores.

### 3. First-run setup and legacy owner linking require SETUP_CODE (#42)

- Configure `SETUP_CODE` in the Node environment or as a Worker secret with at least 16
  non-whitespace printable ASCII characters. When it is unset, Node generates a random code
  of at least 32 characters and prints it only at startup while setup or linking is required.
  Workers refuses setup until the secret is configured.
- Verify codes by constant-time comparison of digests. Never log a submitted or configured
  code. SQLite persists failure counters across restarts and evictions. Return HTTP 429 until
  the rate-limit window passes and clear the failures when the owner links their account.

### 4. The owner is the Notion person proven by notion-get-self (#42)

- After a completed Notion MCP OAuth flow, call `notion-get-self` directly with the freshly
  exchanged credential. Keep this tool outside the adapter's upstream allowlist.
- Require a user with type `person` and a UUID `user.id`. Email, workspace ID, and values
  supplied by the caller are never proof of identity. Store only SHA-256 of the canonical
  lowercase UUID in `users.notion_user_id_hash`.
- Dashboard reconnect must prove the same owner. Disconnect preserves the owner hash.
  Password sign-in is removed. Legacy linking clears the email and password hash.

### 5. Write guards must be driver-neutral and security state must live in SQLite (#39)

Never rely on `.run().changes` for single-use or race-guarded writes, and never keep security
enforcement state only in process memory.

- `drizzle-orm/durable-sqlite`'s `run()` returns a cursor with no `.changes` property, so
  `.run().changes` checks pass on Node (`better-sqlite3`) and fail silently on Cloudflare
  Workers. Use `.returning()` plus row-count checks (as in `packages/core/src/write-guards.ts`)
  and test new guards against both drivers.
- Cloudflare Workers Durable Objects evict after short idle periods. State that decides allow,
  deny, hopping protection, or rate limits (`session_capabilities`, `session_cap_generations`,
  `transport_sessions`, `setup_code_failures`) must be persisted in SQLite, never kept only in
  in-memory maps.

### 6. Enable `PRAGMA foreign_keys = ON` after SQLite migrations and verify real upgrades (#42)

Never enable `PRAGMA foreign_keys = ON` before running Drizzle migrations, and avoid
`DROP TABLE` rebuilds of referenced parent tables such as `users`.

- Drizzle's synchronous SQLite migrator runs inside `BEGIN...COMMIT`, where SQLite ignores
  `PRAGMA foreign_keys = OFF`. Dropping a parent table while `foreign_keys = ON` triggers
  `ON DELETE CASCADE` across every `user_id` foreign key and wipes real databases on upgrade,
  even though fresh-schema tests pass.
- Both `openDatabase` (`packages/core/src/db/node.ts`) and `migrateDurableDatabase`
  (`apps/worker/src/db.ts`) must enable `PRAGMA foreign_keys = ON` and run
  `PRAGMA foreign_key_check` only after `migrate()`. Any migration that alters a referenced
  parent table must be covered by a real-upgrade test starting from earlier migrations with
  seeded child rows.

### 7. Only the ScopeMCP web page approves scopes and expansions (#43)

- In-chat UI, elicitation responses (including accept), and app-only tools such as
  `scope_setup_status` never approve or change a scope. Form-mode elicitation is never
  used for approval.
- Only an authenticated ScopeMCP web request from the ticket's signed-in owner (cookie
  plus CSRF, plus the approval `csrfNonce` for expansions) saves a scope or decides an expansion.
- The status ticket travels only in result `_meta`, is distinct from the bind ticket and
  approval request ID, and returns the same opaque expired result for every mismatch.

### 8. Workers secrets stay out of Durable Object storage and the issuer origin is pinned at first setup (#45)

- On Cloudflare Workers, `VAULT_MASTER_KEY` is a deploy-time Worker secret. Never store it
  next to the data it protects in Durable Object storage.
- Missing or invalid secrets fail closed with HTTP 503 on the routes that require them
  and never echo their values.
- With `PUBLIC_BASE_URL` unset, pin the issuer origin in Durable Object SQLite
  (`instance_settings`) inside the first owner-linking transaction. Only HTTPS and
  loopback HTTP origins can be pinned.
- Requests on other origins use the stored pin without changing it. OAuth and MCP return
  HTTP 503 before setup. An explicit `PUBLIC_BASE_URL` takes precedence. A linked database
  with neither an explicit URL nor a pin fails closed.
