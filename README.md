# ScopeMCP

ScopeMCP is a self-hosted MCP gateway that limits which documents an AI agent can read,
separately for each conversation. You choose the pages or folders for a conversation. The
agent can then search and read only those, live from the original service.

> **Status:** Stage 2 supports Claude and ChatGPT × Notion and Google Drive over OAuth 2.1
> with dynamic client registration (`none`, `client_secret_post`, and `client_secret_basic`),
> PKCE S256, and RFC 9207 `iss`. One conversation can have a mixed Notion + Google Drive
> scope, kept separate from other conversations through `_meta["com.anthropic/session"]` and
> `_meta["openai/session"]`. Profile URLs and signed session codes support clients without
> host session metadata. Use the web UI to connect services, manage scopes, decide expansion
> requests, and review metadata-only audit logs. Google Drive uses your own Google Cloud OAuth
> client and is optional: without it, ScopeMCP runs Notion-only and never contacts Google.

```text
Claude / ChatGPT -> ScopeMCP (OAuth 2.1 + policy gateway) -> Notion MCP / Google Drive MCP
```

## Roadmap

| Stage | Clients × services                           | Status  |
| ----- | -------------------------------------------- | ------- |
| 1a    | Claude × Notion                              | Done    |
| 1b    | Claude and ChatGPT × Notion                  | Done    |
| 2     | Claude and ChatGPT × Notion and Google Drive | Current |

## Protection boundary

ScopeMCP controls only the requests that go through it. It cannot control the built-in
connectors, integrated search or cross-chat memory of the AI client. Turn those off for the
services that you connect to ScopeMCP. In Claude and ChatGPT, turn off both the built-in
Notion connector and the built-in Google Drive connector. The dashboard checklist lists these
steps. Content that has already appeared in a conversation or in memory cannot be recalled.

## Install on Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/g-seo/scopemcp)

The Workers Free plan supports ScopeMCP's SQLite-backed Durable Object. When prompted, enter
`VAULT_MASTER_KEY` (generate it with `openssl rand -base64 32` and keep it for the lifetime
of your data) and a separate `SETUP_CODE` (16 to 512 printable ASCII characters without
whitespace).

If the deploy flow skips the prompts, add both values as **Secret** under **Workers & Pages →
scopemcp → Settings → Variables and Secrets** and deploy.

Open `https://<worker>.workers.dev/ui/setup`, enter the setup code, and sign in with Notion.
First setup pins that origin for your MCP connectors.

See [updates](docs/CLOUDFLARE_WORKERS.md#updates), [custom domains](docs/CLOUDFLARE_WORKERS.md#optional-custom-domain),
and the [live verification runbook](docs/CLOUDFLARE_LIVE_VERIFICATION.md).

## Development

You need Node.js 22.12 or later.

```sh
corepack enable        # provides the pinned pnpm version
pnpm install
pnpm dev               # gateway on :3000, web UI on http://localhost:5173/ui/
```

| Command            | Purpose                                            |
| ------------------ | -------------------------------------------------- |
| `pnpm build`       | Type-check and build all packages                  |
| `pnpm test`        | Run the tests                                      |
| `pnpm lint`        | Check formatting and lint rules                    |
| `pnpm format`      | Fix formatting and safe lint problems              |
| `pnpm db:generate` | Create a migration after a change to the DB schema |

To run the production build, use `pnpm build && pnpm start` and open http://127.0.0.1:3000.
On first run, open `/ui/setup`, enter your setup code, and select **Continue with Notion**.
Use a Notion person account to set up the owner and connect Notion. Set `SETUP_CODE` to
16 to 512 printable ASCII characters without whitespace, or use the random code printed in
the Node startup console. On Workers, set `SETUP_CODE` as a Worker secret before setup.
To upgrade a password-only installation, follow the same flow to link your existing owner
and keep your data. After setup, use **Sign in with Notion**.

The MCP endpoint is
`${PUBLIC_BASE_URL}/mcp`, which defaults to `http://127.0.0.1:3000/mcp`. Set
`PUBLIC_BASE_URL` to your public HTTPS origin for remote clients such as Claude and ChatGPT.
To change the settings, copy [.env.example](.env.example) to `.env`.

Set `SCOPEMCP_DEBUG_PROTOCOL=1` (or `true`) to turn on opt-in protocol debug logging. It is
off by default and logs metadata only. It never logs tokens, client secrets, auth codes,
PKCE values, cookies, CSRF tokens, raw session keys, `session_token` codes, tool arguments,
or document titles, bodies and snippets. The variable accepts only `1`, `0`, `true` or
`false`. Each OAuth discovery, registration, consent and token request, and each MCP HTTP
401/405 response and JSON-RPC request, writes one JSON line to stdout. A line holds
allowlisted method, tool, grant and auth-method names, validated redirect hosts, whether
`resource` was sent and the effective resource (`/mcp` or `/mcp/p/:slug`), and 12-character
SHA-256 prefixes of host session keys and `Mcp-Session-Id`. Unrecognized caller strings are
logged as `unknown`.

After 10 failed setup-code attempts within 15 minutes, `/api/setup` returns HTTP 429 until
the window passes. SQLite retains the limit across restarts and clears failures after setup.

### Clients and sessions

- Connect Claude or ChatGPT to `${PUBLIC_BASE_URL}/mcp` for per-conversation scopes.
  Follow the setup link from `scope_setup` to select the Notion pages and Google Drive files
  and folders for that conversation. See
  [Mixed Notion + Google Drive sessions](#mixed-notion--google-drive-sessions).
- Create a Profile URL in `/ui/sessions` and copy the endpoint
  `${PUBLIC_BASE_URL}/mcp/p/<slug>`. The URL selects the profile and takes precedence over
  host metadata. The OAuth client must support the RFC 8707 `resource` parameter and request
  the exact endpoint as its resource. Tokens issued without `resource` work only on `/mcp`
  and receive HTTP 401 on `/mcp/p/` endpoints.
- Create a signed session code (`scp_...`) in `/ui/sessions`. Pass it as the
  `session_token` tool argument on `/mcp`. The first OAuth client to use the code binds
  the session to its client ID. If the client re-registers, use **Reset client binding**
  to let the next client claim the binding. Revoking the session also clears the binding.
  Keep codes private. Existing codes stay valid across rotation while their signing key
  remains in `VAULT_PREVIOUS_KEYS`.
- Combining a code with host metadata or a Profile URL, using a code bound to a different
  OAuth client, or switching signed sessions within the same `Mcp-Session-Id` is denied
  with `SESSION_HOPPING_DETECTED`. Sending both host session keys on `/mcp` without a code
  is denied with `AMBIGUOUS_SESSION_META`.

### Notion connection

ScopeMCP encrypts Notion credentials in SQLite. By default it creates a 32-byte key at
`<DATABASE_PATH>.vault.key` with mode `0600` and reuses it across restarts. Back up the key
with the database. If the key is lost, reconnect Notion.
On POSIX, ScopeMCP refuses to start if the generated key grants group or other access.
Run `chmod 600` on the generated key to fix its permissions. Files supplied through
`VAULT_MASTER_KEY_FILE` can use Docker secret mount permissions.

To supply your own key, set `VAULT_MASTER_KEY` to 32 bytes encoded as base64 or hex, or
set `VAULT_MASTER_KEY_FILE` to a file containing the raw or encoded key. To rotate keys,
set the new key and a new `VAULT_KEY_ID`, then list old keys in `VAULT_PREVIOUS_KEYS` as
`keyId:base64,...`. Credentials are encrypted with the current key on the next save or
refresh.

Disconnecting Notion deletes the local credentials and requests token revocation when
the upstream server advertises a revocation endpoint. Still remove ScopeMCP under
Notion Settings > Connections. Signing in with Notion again reconnects Notion.
Dashboard reconnect requires the same Notion person account you use to sign in.

`NOTION_MCP_URL` overrides `https://mcp.notion.com/mcp`, for example to use a local mock.
`APPROVAL_TTL_SECONDS` sets how long a scope expansion request can be approved, from 60 to
86400 seconds, with a default of 900 seconds.

In development, set `PUBLIC_BASE_URL=http://127.0.0.1:5173` and open the dashboard on
that origin so the OAuth callback returns through Vite's API proxy.

### Docker

```sh
cp .env.example .env   # optional: PUBLIC_BASE_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ...
docker compose up --build
```

Compose loads `.env` when it exists. A missing `.env` is not an error. Compose then pins the
container settings `HOST=0.0.0.0`, `PORT=3000`, `DATABASE_PATH=/data/scopemcp.db` and
`WEB_DIST=/app/web`. These pinned values take precedence over `.env`, so a copy of
`.env.example` cannot break container networking or move the database off the volume.

Compose publishes the gateway on `127.0.0.1:3000` only. For Claude, ChatGPT and the Google
OAuth callback, put a TLS reverse proxy or a tunnel in front of it, and set `PUBLIC_BASE_URL`
to that public HTTPS origin. Data, including the generated vault key, is kept in the
`scopemcp-data` volume. Back it up. `.env` holds secrets such as `GOOGLE_CLIENT_SECRET`, so
keep it out of version control and readable only by you.

### Google Drive connection

Google Drive is optional. It uses a personal OAuth 2.0 client in your own Google Cloud
project. ScopeMCP connects to the official Drive MCP server at
`https://drivemcp.googleapis.com/mcp/v1` through the `gdrive` adapter
(`@scopemcp/adapter-gdrive`).

1. In the [Google Cloud console](https://console.cloud.google.com/), create or select a
   personal project.
2. In that project, enable the Google Drive API (`drive.googleapis.com`) and the Google Drive
   MCP API (`drivemcp.googleapis.com`).
3. Configure the OAuth consent screen (Google Auth Platform). For a personal gateway, select
   the **External** audience in **Testing** status and add your own Google account as a test
   user. In a Google Workspace organization, you can select **Internal** instead. Add the
   scopes `https://www.googleapis.com/auth/drive.readonly` (`drive.readonly`) and `openid`.
4. Create an OAuth client ID of type **Web application**. If the console shows the option,
   select **Use this client for an AI-powered agent**. Add this exact authorized redirect URI:

   ```text
   ${PUBLIC_BASE_URL}/api/adapters/gdrive/callback
   ```

   For example: `https://scopemcp.example.com/api/adapters/gdrive/callback`. The URI must
   match `PUBLIC_BASE_URL` exactly, including the scheme and any port.
5. Put the client ID and secret in the server environment, for example in `.env`. Then
   restart ScopeMCP.

   ```sh
   GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=...
   # Optional: project ID or number for the x-goog-user-project quota header.
   # GOOGLE_CLOUD_PROJECT=my-project-id
   ```

6. In the dashboard, select **Connect** next to Google Drive.

| Variable               | Purpose                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GOOGLE_CLIENT_ID`     | OAuth client ID. Set it together with `GOOGLE_CLIENT_SECRET`.                                                            |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret. Set it together with `GOOGLE_CLIENT_ID`.                                                            |
| `GOOGLE_CLOUD_PROJECT` | Optional. Project ID or number sent as `x-goog-user-project` on Drive MCP requests only, never on OAuth requests.        |
| `GDRIVE_MCP_URL`       | Optional. Replaces `https://drivemcp.googleapis.com/mcp/v1`, for example with a local mock (HTTPS, or HTTP on loopback). |

When Google Drive is not configured or not usable:

- If both variables are unset, ScopeMCP starts normally and Notion works as before. If only
  one of the pair is set, or a value is invalid, ScopeMCP does not start and reports an error.
- While Google Drive is not configured, ScopeMCP blocks every Google Drive operation and
  sends no request to Google, even if earlier Drive credentials remain in SQLite. The
  dashboard shows **Server setup required**, disables **Connect**, and shows the variables
  and the exact callback URL.
- The Drive grants of an unconfigured or inactive Drive connection (for example,
  **Reauthorization required**) become dormant. They stay stored, but MCP clients never see them in
  `scope_status`, `tools/list` or `tools/call`, and they do not unmask Drive links in Notion
  content. When you edit other services in the web UI, you can keep dormant grants unchanged
  or remove them. You cannot add Drive grants until Drive is configured and active again.
- Disconnecting Google Drive deletes the local credentials and requests token revocation at
  Google. In the same transaction, it removes all of your Drive scope rules and expires your
  pending Drive approvals. Notion rules and other users are not changed. After you
  disconnect, also open Google Account > Security > Third-party apps & services and remove
  ScopeMCP.
- If you reconnect with the same Google account, your Drive rules and pending approvals stay.
  If you reconnect with a different account, they are removed in the same transaction. A
  Drive tool call that is in progress while the account changes fails closed.

The adapter calls only `get_file_metadata`, `read_file_content` and `search_files`. It exposes
two tools:

- `gdrive_search` searches the approved folders with `'<folderId>' in ancestors and
  trashed = false` and `excludeContentSnippets: true`. It verifies every hit against live
  metadata and never returns upstream snippets.
- `gdrive_read` returns the body text of one file. It always calls `read_file_content` with
  `includeComments: false` and never returns comments. It can read the body while it verifies
  the parent folders, and it discards the body if the file is denied.

A rule selects a file or folder by its exact, case-sensitive ID: `AbC` and `abc` are
different resources. Browsing `root` or a My Drive URL stores the concrete root folder ID
that Google returns, never the literal `root`. ScopeMCP verifies every new Drive rule live
with `get_file_metadata` before it saves the rule: the ID and type must match, and the item
must not be trashed or a shortcut. Each read walks the live parent folders and stops at the
nearest approved folder. A Shared Drive ID can replace a missing parent only when that Shared
Drive root is approved. A shortcut is readable only when both the shortcut and its target are
in scope. Missing, inaccessible, trashed, moved, malformed and failed resources all return
the same `ACCESS_DENIED_OR_NOT_FOUND` result.

### Mixed Notion + Google Drive sessions

One conversation, Profile URL or signed session can hold Notion rules and Google Drive rules
together, up to 100 rules in total.

- **One screen, one save.** In `/ui/bind` (the `scope_setup` link) and in the editors of
  `/ui/sessions`, you switch between services, browse each one, and save the whole selection
  at once. The same ID in Notion and in Drive, and Drive IDs that differ only in case, are
  separate selections.
- **Preload.** `GET /api/bind` returns the current rules of exactly that user, host and
  conversation. Adding Google Drive keeps the Notion rules, and the reverse.
- **Replacement.** A unified save (`{ rules: [{ adapterId, selector, displayLabel }] }`)
  replaces all rules of the session and expires all of its pending approvals.
  `/api/bind`, `/api/profiles`, `/api/signed-sessions` and `/api/sessions/:id/rules` accept
  it. The legacy single-service form (`{ adapterId, rules }`) still works. It replaces only
  the rules and pending approvals of that service.
- **Host conversations.** Edit a Claude or ChatGPT conversation through a new `scope_setup`
  link. Edit Profile URLs and signed sessions in `/ui/sessions`. To remove the last rule, use
  **Revoke this rule** or **Revoke entire session**. An empty save is rejected.
- **Expansion.** `scope_request_expansion` takes `{ adapterId, selector, reason }` with one
  flat schema for every active service. A person approves the request in the web UI, and
  ScopeMCP verifies a Drive target live at approval. An MCP client cannot approve its own
  request.
- **Cross-service masking.** A Google Drive link in Notion content, or a Notion link in Drive
  content, stays only when the session explicitly grants that exact resource. Otherwise the
  link and its label are replaced with `[masked]`. Dormant grants never unmask links.
- **Errors.** A denied or missing resource returns `ACCESS_DENIED_OR_NOT_FOUND`. A call to a
  service that has no active rule in the session returns `SCOPE_NOT_CONFIGURED`.
- **Audit.** Audit logs hold metadata only. Notion UUIDs are stored unchanged. A Drive ID is
  stored unchanged only on a live `ALLOW` whose upstream response named that ID, or on a
  revocation that live metadata confirms. Other Drive targets are stored as
  `gdrive:sha256:<16hex>`. Searches have no target.

### Layout

| Path                      | Content                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `packages/adapter-sdk`    | Contract between the core and the service adapters             |
| `packages/core`           | Adapter registry, database, token vault and upstream transport |
| `packages/adapter-notion` | Notion adapter for scope browsing, search, fetch and queries   |
| `packages/adapter-gdrive` | Google Drive adapter for scope browsing, search and reads      |
| `apps/server`             | Gateway server                                                 |
| `apps/web`                | Control plane web UI                                           |

## Post-merge manual checklist

Automated tests cover Stage 2 against local mocks of Notion MCP, Google OAuth and Drive MCP.
The Drive mock follows Google's published response schemas
(`packages/core/test/support/mock-google-upstream.ts`, `apps/server/test/stage2-e2e.test.ts`).
The tests never contact Google. After merge, verify the following with live services.

Notion and clients:

- Connect and disconnect a real Notion account in the ScopeMCP dashboard. Then remove
  ScopeMCP under Notion Settings > Connections.
- In a real Claude.ai conversation connected over public HTTPS, request a scope expansion.
  Approve it in the browser, verify Claude can read the document, then revoke the rule and
  verify Claude can no longer fetch it through ScopeMCP.
- On ChatGPT.com, enable developer mode and add a custom connector with the public HTTPS
  `/mcp` URL. Complete dynamic client registration and OAuth consent. Confirm that the
  connector discovers the Notion, Google Drive and scope tools with their read-only,
  destructive, and open-world annotations.
- Observe whether `_meta["openai/session"]` stays stable through a long ChatGPT conversation
  and after reloading the chat.
- Try a `/mcp/p/<slug>` Profile URL in ChatGPT and record whether the OAuth flow sends the
  exact URL as the RFC 8707 `resource`. If `/authorize` omits the parameter, the token is
  bound to `/mcp`, so verify that the profile endpoint returns HTTP 401. If only `/token`
  omits it, the token inherits the resource approved at `/authorize`. With
  `SCOPEMCP_DEBUG_PROTOCOL=1`, the `resourceParamPresent` and `resolvedResource` fields show
  which case occurred.

Google OAuth and Drive MCP, with a real personal GCP project:

- Start ScopeMCP without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Confirm the dashboard
  guidance, and confirm that no request reaches Google.
- Configure the OAuth client as described above and connect Google Drive. Confirm that the
  consent screen asks only for `drive.readonly` and `openid`, and that the callback returns
  to the dashboard. Keep the gateway running past the access token lifetime (about one hour)
  and confirm that the token refresh keeps Drive working.
- Reconnect with the same Google account and confirm that the Drive rules stay. Reconnect with
  a different Google account and confirm that the Drive rules and pending Drive approvals are
  removed and the Notion rules stay.
- Disconnect Google Drive and confirm that the Drive rules are removed. Then open Google
  Account > Security > Third-party apps & services and remove any remaining ScopeMCP access.
- Set `GOOGLE_CLOUD_PROJECT` and confirm that Drive MCP requests succeed with the quota
  project.
- Call `get_file_metadata`, `read_file_content` and `search_files` on
  `drivemcp.googleapis.com` and compare the responses with the parser in
  `packages/adapter-gdrive/src/drive-format.ts`. Check the `fileContent`, `commentThreads`,
  `textFormattingNotSupported`, `parentId`, `sharedDriveId` and `shortcutDetails` fields.
  Confirm that `search_files` accepts the `parentId = '<id>'` and `'<id>' in ancestors`
  queries.
- Browse `root` and a My Drive URL. Verify that the stored rule holds the concrete root
  folder ID.
- In a Shared Drive, approve one subfolder. Verify that its files are readable and that a
  sibling folder, the Shared Drive root and files that omit `parentId` are denied. Then
  approve the Shared Drive root and verify that its files become readable.
- Put a shortcut to an outside file in an approved folder, and a shortcut to an approved
  file in an outside folder. Verify that `gdrive_read` and `gdrive_search` deny both. Verify
  that an in-scope shortcut to an in-scope file is readable.
- Move an approved file out of its approved folder, and move another one to the trash. Verify
  that `gdrive_read` denies both with `ACCESS_DENIED_OR_NOT_FOUND`.
- Add a comment to an approved Google Doc. Verify that `gdrive_read` returns the body
  without the comment text.

Mixed Notion + Google Drive chats:

- In two Claude conversations and two ChatGPT chats, bind each one to a different mixed
  Notion + Drive scope in one save. Verify that each chat can search and read only its own
  Notion pages and Drive files, and none of the other chat's.
- Request a Drive scope expansion from one chat and approve it in the web UI. Verify that only
  that chat gets access. Revoke the Drive rule and verify that Notion access does not change.
- Put an approved and an unapproved Drive link in a Notion page, and Notion links in a Google
  Doc. Verify that only the approved links stay and the others show `[masked]`.
- Repeat a mixed scope with a Profile URL and with a signed session code.
- In `/ui/audit`, confirm that the entries show no titles, snippets or tokens.

## Documents

The design documents are in Korean.

- [Specification](docs/SPEC_DRAFT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Cloudflare Workers](docs/CLOUDFLARE_WORKERS.md)
- [Cloudflare live verification](docs/CLOUDFLARE_LIVE_VERIFICATION.md)

## License

[Apache-2.0](LICENSE)
