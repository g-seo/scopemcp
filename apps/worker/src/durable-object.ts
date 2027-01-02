import { DurableObject } from 'cloudflare:workers';
import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry } from '@scopemcp/core';
import {
  createApp,
  createOriginPinningApp,
  createUpstreamServices,
  setupBlockedResponse,
} from '@scopemcp/server';
import { workerConfig } from './config.js';
import { migrateDurableDatabase, openDurableDatabase } from './db.js';
import { assetsUi } from './ui.js';

export class ScopeMcpDurableObject extends DurableObject<Env> {
  private handler?: (request: Request) => Response | Promise<Response>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const db = openDurableDatabase(ctx.storage);
      await migrateDurableDatabase(db, ctx.storage);
      const result = workerConfig(env);
      if (!result.ok) {
        const fixes = [
          'In the Cloudflare dashboard, open Workers & Pages > scopemcp > Settings > Variables and Secrets.',
          'Set VAULT_MASTER_KEY as a Secret. Generate it with openssl rand -base64 32 and keep the same key for existing data. You can also run npx wrangler secret put VAULT_MASTER_KEY from the repository root.',
        ];
        if (result.setupCodeMissing) {
          fixes.push(
            'Add the SETUP_CODE Secret (16 to 512 printable ASCII characters without whitespace), or run npx wrangler secret put SETUP_CODE.',
          );
        }
        this.handler = (request) =>
          setupBlockedResponse(request, {
            error: 'server_misconfigured',
            title: 'ScopeMCP setup is blocked',
            message: result.problems.join(' '),
            fixes,
          });
        return;
      }
      const { publicBaseUrl, vaultKeyring, google, ...shared } = result.config;
      const deps = {
        ...shared,
        db,
        adapters: new AdapterRegistry([notionAdapter, gdriveAdapter]),
        upstream: createUpstreamServices({
          db,
          vaultKeyring,
          google,
          fetch: (input, init) => globalThis.fetch(input, init),
        }),
        registerUi: assetsUi(env.ASSETS),
      };
      const app = publicBaseUrl
        ? createApp({ ...deps, publicBaseUrl })
        : createOriginPinningApp(deps);
      this.handler = (request) => app.fetch(request);
    });
  }

  override fetch(request: Request): Response | Promise<Response> {
    return (
      this.handler?.(request) ??
      Response.json(
        {
          error: 'server_misconfigured',
          message: 'ScopeMCP could not open its Durable Object database.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      )
    );
  }
}
