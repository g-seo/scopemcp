# ScopeMCP

ScopeMCP is a self-hosted MCP gateway that limits which documents an AI agent can read,
separately for each conversation. You choose the pages or folders for a conversation. The
agent can then search and read only those, live from the original service.

> **Status:** early development. The gateway supports OAuth 2.1 client connections and
> the `scope_status` and `scope_setup` MCP tools. You can connect Notion from the dashboard
> and choose a document scope for each Claude conversation through `/ui/bind`.
> Notion data access is planned for later Stage 1a issues.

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

### Notion connection

ScopeMCP encrypts Notion credentials in SQLite. By default it creates a 32-byte key at
`<DATABASE_PATH>.vault.key` with mode `0600` and reuses it across restarts. Back up the key
with the database. If the key is lost, reconnect Notion.

To supply your own key, set `VAULT_MASTER_KEY` to 32 bytes encoded as base64 or hex, or
set `VAULT_MASTER_KEY_FILE` to a file containing the raw or encoded key. To rotate keys,
set the new key and a new `VAULT_KEY_ID`, then list old keys in `VAULT_PREVIOUS_KEYS` as
`keyId:base64,...`. Credentials are encrypted with the current key on the next save or
refresh.

`NOTION_MCP_URL` overrides `https://mcp.notion.com/mcp`, for example to use a local mock.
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
| `packages/adapter-notion` | Notion adapter (skeleton, denies every call)                   |
| `apps/server`             | Gateway server                                                 |
| `apps/web`                | Control plane web UI                                           |

## Post-merge manual checklist

- Connect and disconnect a real Notion account in the ScopeMCP dashboard. Then remove
  ScopeMCP under Notion Settings > Connections.

## Documents

The design documents are in Korean.

- [Specification](docs/SPEC_DRAFT.md)
- [Architecture](docs/ARCHITECTURE.md)

## License

[Apache-2.0](LICENSE)
