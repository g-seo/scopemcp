# ScopeMCP

ScopeMCP is a self-hosted MCP gateway that limits which documents an AI agent can read,
separately for each conversation. You choose the pages or folders for a conversation. The
agent can then search and read only those, live from the original service.

> **Status:** early development. The project structure, adapter contract and database schema
> exist. The gateway does not serve MCP requests yet, and there is no release.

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
To change the settings, copy [.env.example](.env.example) to `.env`.

### Docker

```sh
docker compose up --build
```

Compose publishes the gateway on `127.0.0.1:3000` only. Data is kept in the `scopemcp-data`
volume.

### Layout

| Path                      | Content                                            |
| ------------------------- | -------------------------------------------------- |
| `packages/adapter-sdk`    | Contract between the core and the service adapters |
| `packages/core`           | Adapter registry, database schema and migrations   |
| `packages/adapter-notion` | Notion adapter (skeleton, denies every call)       |
| `apps/server`             | Gateway server                                     |
| `apps/web`                | Control plane web UI                               |

## Documents

The design documents are in Korean.

- [Specification](docs/SPEC_DRAFT.md)
- [Architecture](docs/ARCHITECTURE.md)

## License

[Apache-2.0](LICENSE)
