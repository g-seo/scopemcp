# ScopeMCP

ScopeMCP is a self-hosted MCP gateway that limits which documents an AI agent can read,
separately for each conversation. You choose the pages or folders for a conversation. The
agent can then search and read only those, live from the original service.

> **Status:** Stage 1a supports connecting Claude to Notion through OAuth 2.1 and choosing
> a read scope for each conversation through `/ui/bind`. The `scope_request_expansion` MCP
> tool sends requests to the web approval queue. The dashboard also provides per-conversation
> scope revocation, a metadata-only audit viewer, and a client protection checklist.

```text
Claude / ChatGPT -> ScopeMCP (OAuth 2.1 + policy gateway) -> Notion MCP / Google Drive MCP
```

## Roadmap

| Stage | Clients × services                |
| ----- | --------------------------------- |
| 1a    | Claude × Notion                   |
| 1b    | ChatGPT × Notion                  |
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
`PUBLIC_BASE_URL` to your public HTTPS origin for remote clients such as Claude.
To change the settings, copy [.env.example](.env.example) to `.env`.

After 10 failed sign-ins for one email, or 200 failed sign-ins in total, within 15 minutes,
`/api/login` returns HTTP 429 until the window passes. Lockouts are kept in memory, so
restarting the server clears them.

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
| `apps/server`             | Gateway server                                                 |
| `apps/web`                | Control plane web UI                                           |

## Post-merge manual checklist

- Connect and disconnect a real Notion account in the ScopeMCP dashboard. Then remove
  ScopeMCP under Notion Settings > Connections.
- In a real Claude.ai conversation connected over public HTTPS, request a scope expansion.
  Approve it in the browser, verify Claude can read the document, then revoke the rule and
  verify Claude can no longer fetch it through ScopeMCP.

## Documents

The design documents are in Korean.

- [Specification](docs/SPEC_DRAFT.md)
- [Architecture](docs/ARCHITECTURE.md)

## License

[Apache-2.0](LICENSE)
