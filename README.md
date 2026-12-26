# ScopeMCP

ScopeMCP is a self-hosted MCP gateway that limits which documents an AI agent can read,
separately for each conversation. You choose the pages or folders for a conversation. The
agent can then search and read only those, live from the original service.

> **Status:** Stage 1b supports Claude and ChatGPT × Notion over OAuth 2.1 with dynamic
> client registration (`none`, `client_secret_post`, and `client_secret_basic`), PKCE S256,
> and RFC 9207 `iss`. Conversations can have separate scopes through
> `_meta["com.anthropic/session"]` and `_meta["openai/session"]`. Profile URLs and signed
> session codes support clients without host session metadata. Use the web UI to manage scopes,
> decide expansion requests, and review metadata-only audit logs.
>
> Stage 2 is in progress. The `@scopemcp/adapter-gdrive` package implements the Google Drive
> adapter, but the gateway does not register it yet, so Google Drive cannot be connected.

```text
Claude / ChatGPT -> ScopeMCP (OAuth 2.1 + policy gateway) -> Notion MCP / Google Drive MCP
```

## Roadmap

| Stage | Clients × services                |
| ----- | --------------------------------- |
| 1a    | Claude × Notion                   |
| 1b    | Claude and ChatGPT × Notion       |
| 2     | Claude and ChatGPT × Google Drive |

## Protection boundary

ScopeMCP controls only the requests that go through it. It cannot control the built-in
connectors, integrated search or cross-chat memory of the AI client. Turn those off for the
services that you connect to ScopeMCP.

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
On first run, open `/ui/setup` to create the admin account. The MCP endpoint is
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

After 10 failed sign-ins for one email, or 200 failed sign-ins in total, within 15 minutes,
`/api/login` returns HTTP 429 until the window passes. Lockouts are kept in memory, so
restarting the server clears them.

### Clients and sessions

- Connect Claude or ChatGPT to `${PUBLIC_BASE_URL}/mcp` for per-conversation scopes.
  Follow the setup link from `scope_setup` to select the Notion pages for that conversation.
- Create a Profile URL in `/ui/sessions` and copy the endpoint
  `${PUBLIC_BASE_URL}/mcp/p/<slug>`. The URL selects the profile and takes precedence over
  host metadata. The OAuth client must support the RFC 8707 `resource` parameter and request
  the exact endpoint as its resource. Tokens issued without `resource` work only on `/mcp`
  and receive HTTP 401 on `/mcp/p/` endpoints.
- Create a signed session code (`scp_...`) in `/ui/sessions`. Pass it as the
  `session_token` tool argument on `/mcp`. The first OAuth client to use the code binds
  the session to its client ID. If the client re-registers, use **클라이언트 연결 초기화**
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
Notion Settings > Connections.

`NOTION_MCP_URL` overrides `https://mcp.notion.com/mcp`, for example to use a local mock.
`APPROVAL_TTL_SECONDS` sets how long a scope expansion request can be approved, from 60 to
86400 seconds, with a default of 900 seconds.

In development, set `PUBLIC_BASE_URL=http://127.0.0.1:5173` and open the dashboard on
that origin so the OAuth callback returns through Vite's API proxy.

### Docker

```sh
docker compose up --build
```

Compose publishes the gateway on `127.0.0.1:3000` only. Data is kept in the `scopemcp-data`
volume.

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

- Connect and disconnect a real Notion account in the ScopeMCP dashboard. Then remove
  ScopeMCP under Notion Settings > Connections.
- In a real Claude.ai conversation connected over public HTTPS, request a scope expansion.
  Approve it in the browser, verify Claude can read the document, then revoke the rule and
  verify Claude can no longer fetch it through ScopeMCP.
- On ChatGPT.com, enable developer mode and add a custom connector with the public HTTPS
  `/mcp` URL. Complete dynamic client registration and OAuth consent. Confirm that the
  connector discovers the Notion and scope tools with their read-only, destructive, and
  open-world annotations.
- Open two ChatGPT chats and bind each to a different Notion scope. Verify that each chat
  can search and fetch within its own scope and cannot read the other chat's documents.
  Observe whether `_meta["openai/session"]` stays stable through a long conversation and
  after reloading the chat.
- In one ChatGPT chat, request a scope expansion and approve it in the web UI. Verify that
  the chat can read the added document, then revoke the rule and verify that access ends.
- Try a `/mcp/p/<slug>` Profile URL in ChatGPT and record whether the OAuth flow sends the
  exact URL as the RFC 8707 `resource`. If `/authorize` omits the parameter, the token is
  bound to `/mcp`, so verify that the profile endpoint returns HTTP 401. If only `/token`
  omits it, the token inherits the resource approved at `/authorize`. With
  `SCOPEMCP_DEBUG_PROTOCOL=1`, the `resourceParamPresent` and `resolvedResource` fields show
  which case occurred.

After the gateway registers the Google Drive adapter, verify it with a real Google account:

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
  file in an outside folder. Verify that `gdrive_read` and `gdrive_search` deny both.
- Add a comment to an approved Google Doc. Verify that `gdrive_read` returns the body
  without the comment text.

### Google Drive adapter

`@scopemcp/adapter-gdrive` (adapter ID `gdrive`) uses the official Drive MCP server at
`https://drivemcp.googleapis.com/mcp/v1` with the `drive.readonly` and `openid` scopes. It
calls only `get_file_metadata`, `read_file_content` and `search_files`, and exposes two
tools:

- `gdrive_search` searches the approved folders with `'<folderId>' in ancestors` and
  verifies every hit against live metadata.
- `gdrive_read` returns the body text of one file. It always calls `read_file_content` with
  `includeComments: false` and never returns comments.

A rule selects a file or folder by its exact, case-sensitive ID. Browsing `root` or a My
Drive URL stores the concrete root folder ID, never the literal `root`. Each read walks
live parent folders and stops at the nearest approved folder. A Shared Drive ID can stand
in for a missing parent only when that Shared Drive root is approved. A shortcut is readable
only when both the shortcut and its target are in scope. Links to Drive, Docs, Sheets and
Slides files outside the proven scope are replaced with `[masked]`. The tests run against a
mock Drive MCP server that follows Google's published response schemas.

## Documents

The design documents are in Korean.

- [Specification](docs/SPEC_DRAFT.md)
- [Architecture](docs/ARCHITECTURE.md)

## License

[Apache-2.0](LICENSE)
