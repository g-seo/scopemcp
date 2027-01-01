# ScopeMCP on Cloudflare Workers

The Worker forwards every request to one SQLite-backed Durable Object named `scopemcp`.
The object runs the same Hono app as Node and applies Drizzle migrations inside
`blockConcurrencyWhile` before accepting requests. Workers Static Assets serves the built UI
through the app's `/ui` routes. With `run_worker_first`, the Worker also handles asset requests.
Node and Docker continue to run `@hono/node-server` with `better-sqlite3`.

## Local development

Wrangler requires Node.js 22.19.0 or later.

In `apps/worker/.dev.vars`, set `PUBLIC_BASE_URL=http://127.0.0.1:8787` and
`VAULT_MASTER_KEY` to a local secret containing 32 random bytes encoded as base64 or hex. Set `SETUP_CODE` to
16 to 512 printable ASCII characters without whitespace. Open `/ui/setup` to enter the code
and sign in with Notion.
From the repository root, build the UI and start local workerd.

```sh
pnpm --filter @scopemcp/web run build
pnpm --filter @scopemcp/worker dev
```

The UI is at `http://127.0.0.1:8787/ui/`. Use the same local key across restarts to keep
existing encrypted credentials readable. On Cloudflare, set `VAULT_MASTER_KEY` as a Worker
secret. Durable Object storage holds encrypted credentials and key IDs. The key itself stays
in the Worker binding. For rotation, set a new `VAULT_KEY_ID` and `VAULT_MASTER_KEY`, and keep
old keys in the `VAULT_PREVIOUS_KEYS` secret using comma-separated `key_id:key` entries.
Missing or invalid Worker configuration, including an unset key, returns HTTP 503 with
`server_misconfigured`.

## Eviction and restart

The SQLite database survives Durable Object eviction and Node restart. It retains OAuth and
web sessions, stored rules, credentials, audit entries, hashed session capability references,
and signed-session transport bindings. Clearing a conversation's capabilities increments its
generation and deletes its grants in one transaction. Calls that captured an earlier
generation cannot restore those grants. Hopping to another signed session code on the same
`Mcp-Session-Id` remains denied across restarts while that binding is retained. The per-user
cap evicts the oldest binding first across that user's OAuth clients, and repeating a binding
does not move it in the queue.

Setup-code rate-limit counters persist in SQLite across Durable Object eviction and Node
restart. Workers refuses owner setup until the `SETUP_CODE` secret is configured. On Workers, `Date.now()`
advances after I/O, so app timestamps cannot measure CPU consumption. [Cloudflare performance
and timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)

## Post-merge Free-plan CPU measurement

Cloudflare Workers Free includes **10 ms CPU per invocation**.
Run the live measurements manually after merge, or alongside #45. Record CPU limit
errors for any routes that exceed the budget. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

1. Use a test Worker on a Cloudflare Free account and note the commit, date, and authentication
   flow being measured. Build the UI, then run these commands from the repository root.

   ```sh
   pnpm --filter @scopemcp/web run build
   cd apps/worker
   pnpm exec wrangler login
   pnpm exec wrangler secret put VAULT_MASTER_KEY
   pnpm exec wrangler secret put SETUP_CODE
   ```

   Supply a fresh base64- or hex-encoded 32-byte key and a separate setup code at the prompts. If Wrangler offers to
   create the Worker before setting its first secret, confirm for this test deployment.
2. Set `vars.PUBLIC_BASE_URL` in `wrangler.jsonc` to the test Worker's exact HTTPS origin,
   such as `https://scopemcp.<account-subdomain>.workers.dev`. Enable Workers Logs by setting
   `observability.enabled` to `true` with `observability.head_sampling_rate` set to `1`.
   Deploy and verify that `/healthz` returns HTTP 200.

   ```sh
   pnpm exec wrangler deploy
   pnpm exec wrangler tail --format json
   ```

3. Set up a test owner, connect a test Notion workspace, authorize a test MCP client, and bind
   a conversation to a known page. Send requests serially with test data. For each row below,
   collect 20 invocations and record the response status and CPU time in milliseconds. For
   initial setup, use a fresh test deployment and object per sample so each request exercises
   initial setup. For token issue, obtain a fresh authorization code per request. For refresh,
   use the new refresh token returned by the preceding request.
4. Read `cpuTime` from `wrangler tail --format json` where available. Otherwise, open
   **Workers & Pages → scopemcp → Observability**, filter the invocation events by method,
   route and measurement window, and use their CPU duration. Record the Durable Object
   invocation handling the route and distinguish it from the forwarding Worker's invocation
   when both appear. Filter `/mcp` calls by the method or tool being sampled, or use a separate
   measurement window for each. Keep tokens, cookies, and workspace content out of results.
   [Cloudflare real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)
5. Sort the CPU samples, use the median for p50 and the nearest-rank value for p99. With 20
   samples, p99 is the maximum. Record failed or missing samples in Notes and report the
   number of samples with CPU data.

| Route | Method | Samples | CPU p50 (ms) | CPU p99 (ms) | Notes |
| --- | --- | --- | --- | --- | --- |
| Setup | POST `/api/setup` | | | | |
| Notion sign-in callback | GET `/api/auth/notion/callback` | | | | |
| OAuth token issue | POST `/token` | | | | |
| OAuth refresh | POST `/token` | | | | |
| `tools/list` | POST `/mcp` | | | | |
| `notion_search` | POST `/mcp` | | | | |
| `notion_fetch` | POST `/mcp` | | | | |
