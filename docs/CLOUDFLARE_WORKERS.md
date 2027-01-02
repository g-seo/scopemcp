# ScopeMCP on Cloudflare Workers

The Worker forwards every request to one SQLite-backed Durable Object named `scopemcp`.
The object runs the same Hono app as Node and applies Drizzle migrations inside
`blockConcurrencyWhile` before accepting requests. Workers Static Assets serves the built UI
through the app's `/ui` routes. With `run_worker_first`, the Worker also handles asset requests.
Node and Docker continue to run `@hono/node-server` with `better-sqlite3`.

## Deploy on the Free plan

Use the [README Deploy to Cloudflare button](../README.md#install-on-cloudflare-workers)
and connect the new GitHub repository to Workers Builds. Keep the build root at the
repository root so the build can access the pnpm workspace and Wrangler can upload
`apps/web/dist`. The root scripts are `pnpm build` and `pnpm run deploy`. The SQLite-backed
Durable Object uses the Free-plan `new_sqlite_classes` migration. [Cloudflare deploy button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

### Secrets and fallback

Supply these two Worker runtime secrets when prompted.

- `VAULT_MASTER_KEY` is 32 random bytes encoded as base64 or hex. Generate a key with
  `openssl rand -base64 32` and keep it for the lifetime of the encrypted data.
- `SETUP_CODE` is 16 to 512 printable ASCII characters without whitespace. Enter it once
  at `/ui/setup`, then sign in with Notion to link the owner.

If the prompts are unavailable, add both values as **Secret** under **Workers & Pages →
scopemcp → Settings → Variables and Secrets** and deploy. For CLI-managed Workers, run
`pnpm exec wrangler secret put VAULT_MASTER_KEY` and `pnpm exec wrangler secret put SETUP_CODE`
from the repository root.

Durable Object storage holds encrypted credentials and key IDs. The key stays in the
Worker binding. For rotation, set a new `VAULT_KEY_ID` in `wrangler.jsonc` and a new
`VAULT_MASTER_KEY` secret. Retain old keys in the `VAULT_PREVIOUS_KEYS` secret using comma-separated `key_id:key` entries.
A missing or invalid vault key returns HTTP 503 with `server_misconfigured`. The setup
page identifies the binding to fix. With a valid vault key and no setup code, `/healthz`
returns HTTP 200 and setup reports `setup_code_not_configured` on submission.

### Public origin

Open the Worker's intended public HTTPS URL at `/ui/setup`. With `PUBLIC_BASE_URL` unset,
the successful Notion owner-linking transaction pins this origin in the Durable Object
SQLite table `instance_settings`. Local development also accepts loopback HTTP. OAuth
and MCP return HTTP 503 with `setup_required` until setup succeeds. After setup, every
request uses the pinned origin for advertised URLs, including requests sent through
another hostname.

An explicit `PUBLIC_BASE_URL` takes precedence. If an older deployment already linked
its owner without a pin, keep or set `PUBLIC_BASE_URL` to the origin its clients use.
The Worker returns HTTP 503 until this variable is configured.

## Updates

For a Deploy-to-Cloudflare installation, sync the repository in your GitHub account.
Add the upstream remote once, then pull updates and push to the branch connected to
Workers Builds. The push triggers a build and deployment.

```sh
git remote add upstream https://github.com/g-seo/scopemcp
git pull upstream main
git push
```

For a CLI-managed installation, update and redeploy the same Worker from the repository root.

```sh
git pull
pnpm install --frozen-lockfile
pnpm build
pnpm run deploy
```

On startup the Durable Object applies Drizzle migrations inside `blockConcurrencyWhile`
before serving requests. The same Worker and Durable Object retain SQLite data and the
pinned origin. Worker secrets and dashboard-only variables persist (`keep_vars`), and existing
MCP connectors continue to work with the same URL and vault key. Use the
[live verification runbook](CLOUDFLARE_LIVE_VERIFICATION.md) to check an upgrade.

## Optional custom domain

Add the custom domain in the Cloudflare dashboard under **Workers & Pages → scopemcp →
Settings → Domains & Routes**. Set the Worker variable `PUBLIC_BASE_URL` to
`https://<domain>` and deploy. The OAuth issuer and resource URL change. Remove and
re-add the claude.ai and ChatGPT connectors using `https://<domain>/mcp` and complete OAuth
again. Unsetting the variable restores the pinned origin if the instance has one.

## Local development

Wrangler requires Node.js 22.19.0 or later. From the repository root, copy the example
and fill in both secrets with local values. `PUBLIC_BASE_URL` is optional.

```sh
cp .dev.vars.example .dev.vars
pnpm --filter @scopemcp/web run build
pnpm --filter @scopemcp/worker dev
```

Open `http://127.0.0.1:8787/ui/setup` and sign in with Notion after entering the code.
Use the same local key and origin across restarts.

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
Run the live measurements manually after merge with deployment approval. Record CPU limit
errors for any routes that exceed the budget. [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

1. Use a test Worker on a Cloudflare Free account and note the commit, date, and authentication
   flow being measured. Build the UI, then run these commands from the repository root.

   ```sh
   pnpm --filter @scopemcp/web run build
   pnpm exec wrangler login
   pnpm exec wrangler secret put VAULT_MASTER_KEY
   pnpm exec wrangler secret put SETUP_CODE
   ```

   Supply a fresh base64- or hex-encoded 32-byte key and a separate setup code at the prompts. If Wrangler offers to
   create the Worker before setting its first secret, confirm for this test deployment.
2. Enable Workers Logs by setting `observability.enabled` to `true` with
   `observability.head_sampling_rate` set to `1`. Deploy and start a short tail to check
   whether it includes Durable Object `cpuTime`.

   ```sh
   pnpm exec wrangler deploy
   mkdir -p verification
   pnpm exec wrangler tail --format json > verification/cpu-tail.json
   ```

   While the tail is running, send one `GET /healthz` and verify HTTP 200. Stop the tail and
   summarize the capture.

   ```sh
   node apps/worker/scripts/cpu-summary.mjs verification/cpu-tail.json
   ```

   Check that `Durable Object invocations` shows `CPU reported` of at least 1. If it shows 0,
   go to **Workers & Pages → scopemcp → Observability**, export the invocation events for the
   measurement window as JSON, and run the same script on the export. The invocation totals
   include requests to `/healthz`, which has no row in the table. Start a new tail or export
   window when collecting samples. Keep the raw captures under the gitignored `verification/`
   directory because they can contain headers, cookies, and authorization codes.
   [Cloudflare real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)
3. Set up a test owner, connect a test Notion workspace, authorize a test MCP client, and bind a
   conversation to a known page. Collect 20 serial invocations each for `POST /token` issue,
   `POST /token` refresh, `tools/list`, `notion_search`, and `notion_fetch`. Obtain a fresh
   authorization code per token issue request. For refresh, use the new refresh token returned
   by the preceding request.

   For `POST /api/setup` and `GET /api/auth/notion/callback`, use 1–3 fresh-instance samples
   per route. Each disposable Worker instance supplies one sample of each route. Use a unique
   Worker name per instance and set its secrets with that name. For example, run the following
   for the first instance, complete initial setup while the tail is running, and then stop
   the tail and save the capture before deleting the test Worker.

   ```sh
   pnpm exec wrangler deploy --name scopemcp-cpu-setup-1
   pnpm exec wrangler secret put VAULT_MASTER_KEY --name scopemcp-cpu-setup-1
   pnpm exec wrangler secret put SETUP_CODE --name scopemcp-cpu-setup-1
   pnpm exec wrangler tail --name scopemcp-cpu-setup-1 --format json > verification/cpu-setup-1.json
   ```

   ```sh
   pnpm exec wrangler delete --name scopemcp-cpu-setup-1
   ```

4. Try the summary script from the repository root with the synthetic fixture.

   ```sh
   node apps/worker/scripts/cpu-summary.mjs apps/worker/test/fixtures/cpu-summary/wrangler-tail.jsonl
   ```

   The script identifies setup and callback samples by path. For token and MCP samples,
   capture separate measurement windows for each operation. Select the window with inclusive
   `--since` and `--until` bounds and pass its `--label` value. Use `token-issue`,
   `token-refresh`, `tools/list`, `notion_search`, or `notion_fetch`. The label applies to
   every matching path in the selected window. Run this command for a window containing only
   `notion_search` requests on `/mcp`.

   ```sh
   node apps/worker/scripts/cpu-summary.mjs --label notion_search --since 2027-01-02T10:00:00Z --until 2027-01-02T10:05:00Z verification/cpu-tail.json
   ```

   You can also pass several files to aggregate their samples, such as the separate setup
   captures. Use one log source per invocation to avoid counting it twice. For logs already
   annotated with a supported `scopemcpLabel`, the script can group token and MCP samples by
   that label without a window filter. Output contains fixed route, method and target labels,
   counts, and CPU times. Copy the Markdown rows into the table below.
5. Record the Durable Object results and keep forwarding Worker rows separate when both appear.
   The Samples column counts invocations with CPU data. In Notes, record missing CPU and failed
   invocations. Retry a missing one-shot sample on another fresh instance, up to three
   instances total. Add the number of fresh instances used in Notes, for example
   `2 fresh instances`.

   The script reports the median for p50 and the nearest-rank value at ⌈0.99 × n⌉ for p99
   after sorting the `n` samples with CPU data. For up to 100 samples, including the
   20-sample runs, p99 is the maximum.
   For one-shot routes, report the percentiles using the available samples.

   - **1 sample** gives that value for both p50 and p99.
   - **2 samples** give the mean for p50 and the larger value for p99.
   - **3 samples** give the middle value for p50 and the maximum for p99.

   Any individual sample above 10 ms or any CPU limit error counts as a breach regardless
   of p50. If no samples have CPU data, report `n/a` for both percentiles.

| Route | Method | Samples | CPU p50 (ms) | CPU p99 (ms) | Notes |
| --- | --- | --- | --- | --- | --- |
| Setup | POST `/api/setup` | | | | |
| Notion sign-in callback | GET `/api/auth/notion/callback` | | | | |
| OAuth token issue | POST `/token` | | | | |
| OAuth refresh | POST `/token` | | | | |
| `tools/list` | POST `/mcp` | | | | |
| `notion_search` | POST `/mcp` | | | | |
| `notion_fetch` | POST `/mcp` | | | | |
