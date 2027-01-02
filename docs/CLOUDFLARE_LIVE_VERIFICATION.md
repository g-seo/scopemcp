# Cloudflare Workers Free live verification

Run after #45 merges and deployment approval is granted. Use a clean Workers Free account,
an owner account in a disposable Notion workspace, and accounts with access to custom
connectors on claude.ai and ChatGPT. Turn off the clients' direct Notion integrations so
the ScopeMCP connector is the only route to the test workspace. Create three unrelated
Notion pages A, B and C with distinct synthetic titles and body markers.

## 1. Deploy and check the secrets

1. Open the repository README and click **Deploy to Cloudflare**. On the Free plan, keep
   the repository root as the Workers Builds root and record the deployed commit SHA.
   Confirm that the build runs the root `build` and `deploy` scripts, the Worker binds
   `ScopeMcpDurableObject` with SQLite storage, and the setup shows secret fields for only
   `VAULT_MASTER_KEY` and `SETUP_CODE`. Record if the secret prompt is absent.
2. Generate the test key with `openssl rand -base64 32` and a separate setup code of
   16 to 512 printable ASCII characters without whitespace. Keep both securely for the
   rest of the test. Leave `PUBLIC_BASE_URL` unset.
3. Exercise the fallback while the Worker is disposable and before linking the owner.
   If the button required both values up front, deploy with them and temporarily remove
   both secrets from the test Worker. Set `ORIGIN` to the public HTTPS Worker URL without
   a trailing slash. Run the following requests and open `$ORIGIN/ui/setup` in a browser.

   ```sh
   curl -i "$ORIGIN/healthz"
   curl -i "$ORIGIN/.well-known/oauth-authorization-server"
   curl -i "$ORIGIN/ui/setup"
   ```

   Expect HTTP 503 and `server_misconfigured` for the first two, and a 503 HTML page that
   names both required secrets and explains how to set them.
4. Under **Workers & Pages → scopemcp → Settings → Variables and Secrets**, add both values
   as **Secret** and deploy. Confirm `/healthz` returns 200 and discovery still returns
   503 `setup_required` with no issuer. To check the setup-code diagnostic separately,
   temporarily remove only `SETUP_CODE` before setup. Verify `/healthz` still returns 200,
   `/ui/setup` names `SETUP_CODE` and shows no form, and
   `curl -i -X POST "$ORIGIN/api/setup"` returns 503 `setup_code_not_configured`.
   Restore the setup code before continuing.

## 2. Run end to end on both clients

Repeat these steps on **claude.ai** and **ChatGPT**, using a separate fresh test Worker per
client so that each run includes owner setup. Give the two Workers distinct names and use
those names in the dashboard and in any CLI `--name` arguments. Keep both installations for
the upgrade check and record observations for each client.

1. Open `$ORIGIN/ui/setup`. Verify a wrong code is rejected once. Enter the correct code,
   sign in with the Notion person account, and confirm the dashboard reports Notion active.
   Fetch `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`.
   Confirm the issuer and authorization, token and registration URL origins equal `$ORIGIN`
   and the protected resource is `$ORIGIN/mcp`.
2. Use the dashboard's MCP URL and verify the #44 onboarding directions against the client.
   - **claude.ai** — Settings > Connectors > Add custom connector.
   - **ChatGPT** — Settings > Apps > Advanced settings > Developer mode > Create. Select OAuth.
   Name the connector ScopeMCP, enter `$ORIGIN/mcp`, and finish OAuth with the linked Notion
   account. Confirm the app lists its tools.
3. In chat 1, ask the client to run `scope_setup`. Start scope selection from the chat's
   ScopeMCP card or setup link and check whether the status updates in the same chat.
   Follow the prompt to the authenticated ScopeMCP page, choose page A there, save, and
   return to chat 1. If the client falls back to a plain link, record that behavior.
   Verify that accepting a chat prompt alone leaves the scope pending. In a separate chat 2,
   repeat with page B. Ask each chat to search and fetch both A and B. Each should see only
   its own page, with no title, snippet or body marker from the other chat's page.
4. In chat 1, request `scope_request_expansion` for page C. Verify C is inaccessible while
   the request is pending. Open the authenticated ScopeMCP approval page, approve C, then
   verify that chat 1 can fetch C and chat 2 still cannot.
5. In ScopeMCP, open **Conversation scopes** (`/ui/sessions`) and revoke the approved C rule.
   Verify chat 1 loses access immediately, and chat 2 retains access to B only.
6. Open `/ui/audit` and inspect the entries for the successful reads, the denied reads, and
   the expansion request, approval and revocation. Confirm entries contain only metadata
   such as timestamps, decision codes, tool names and resource references, with zero page
   titles, snippets, body text, tokens, cookies or approval links.

## 3. Verify an upgrade in place

1. Record the starting commit, deployed Worker name, discovery issuer, resource URL, and
   synthetic session, rule and audit counts. Confirm both clients' connectors work on their
   respective test Workers before updating. Save the relevant test data in place.
2. Follow the [Workers Builds update path](CLOUDFLARE_WORKERS.md#updates) to pull an upstream
   update into the connected repository and push it. Confirm the build deploys to the same
   Worker. Exercise the documented CLI update path against a CLI-managed test Worker.
   Use a later upstream revision if available. A redeploy of the same commit verifies data
   and connector survival. To exercise #45's migration even without a newer revision, start
   the disposable CLI test Worker from the revision immediately before #45. Build its web UI,
   deploy with `pnpm --filter @scopemcp/worker exec wrangler deploy`, set the two runtime
   secrets and `PUBLIC_BASE_URL` to its HTTPS origin, and complete owner setup and scope
   binding. Then update the checkout to #45 and deploy from the repository root to the same
   Worker. If you chose a different Worker name, use that same `--name` for both deploys.
3. After the first post-deploy request, open **Durable Objects**, select the Worker's
   namespace, open **Data Studio**, and enter the object name `scopemcp`. Run the two
   read-only queries below. Compare the migration timestamp with the latest `when` value
   in `packages/core/drizzle/meta/_journal.json` and compare the origin with the pre-upgrade
   value. When upgrading a pre-#45 linked installation, keep its existing `PUBLIC_BASE_URL`
   and expect an empty `instance_settings` table. If Data Studio is unavailable, record
   that limitation and check discovery, `/healthz`, and retained scopes and audit entries.
   [Cloudflare Durable Objects Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/)

   ```sql
   SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1;
   SELECT public_origin FROM instance_settings WHERE id = 1;
   ```

4. Using both existing connectors without reinstalling or editing them, read the allowed
   pages from the original chats and confirm the revoked page is still denied. Verify the
   same issuer and resource URLs, retained sessions, rules and audit history, and usable
   Notion credentials without replacing either Worker secret.

## Dated results

Enter the date as YYYY-MM-DD and use Pass, Fail or Blocked. Never commit tokens, cookies,
secrets, signed URLs or real workspace content. Record any missing platform capability or
unexpected redirect using only sanitized observations.

| Date | Commit | Client | Step | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| | | Cloudflare Workers Free | Deploy button and dashboard secret fallback | | |
| | | claude.ai | Setup, connector, isolation, expansion, revocation and audit | | |
| | | ChatGPT | Setup, connector, isolation, expansion, revocation and audit | | |
| | | Cloudflare Workers Free | Workers Builds update, migration and connector survival | | |
| | | Cloudflare Workers Free | CLI update and data survival | | |
