import { type Database, schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { type AppDependencies, createApp, createSessionCaps } from './app.js';
import { publicOrigin } from './config.js';
import { hasLinkedOwner } from './notion-sign-in.js';
import { setupBlockedResponse } from './setup-blocked.js';

export function pinnableOrigin(value: string): string | null {
  const url = URL.parse(value);
  if (
    url?.protocol === 'https:' ||
    (url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  ) {
    return url.origin;
  }
  return null;
}

function readPinnedOrigin(db: Database): string | undefined {
  const { instanceSettings } = schema;
  return db
    .select({ origin: instanceSettings.publicOrigin })
    .from(instanceSettings)
    .where(eq(instanceSettings.id, 1))
    .get()?.origin;
}

export function createOriginPinningApp(
  deps: Omit<AppDependencies, 'publicBaseUrl' | 'pinOriginOnSetup'>,
): { fetch(request: Request): Response | Promise<Response> } {
  const { db, sessionCaps = createSessionCaps(db) } = deps;
  const pendingApps = new Map<string, ReturnType<typeof createApp>>();
  let pinnedApp: ReturnType<typeof createApp> | undefined;
  return {
    fetch(request) {
      if (pinnedApp) return pinnedApp.fetch(request);
      const title = 'ScopeMCP setup is blocked';
      let linked: boolean;
      try {
        const pin = readPinnedOrigin(db);
        if (pin !== undefined) {
          pinnedApp = createApp({ ...deps, sessionCaps, publicBaseUrl: publicOrigin(pin) });
          pendingApps.clear();
          return pinnedApp.fetch(request);
        }
        linked = hasLinkedOwner(db);
      } catch {
        return setupBlockedResponse(request, {
          error: 'server_misconfigured',
          title,
          message: 'ScopeMCP could not load its public origin from the Durable Object database.',
          fixes: ['Check the Worker logs and database configuration.'],
        });
      }
      if (linked) {
        return setupBlockedResponse(request, {
          error: 'server_misconfigured',
          title,
          message:
            'The owner is linked but no public origin is pinned. Set PUBLIC_BASE_URL to the HTTPS origin your connectors use and redeploy.',
          fixes: [
            'Add PUBLIC_BASE_URL as a variable under Workers & Pages > scopemcp > Settings > Variables and Secrets.',
          ],
        });
      }
      const origin = pinnableOrigin(request.url);
      if (!origin) {
        return setupBlockedResponse(request, {
          error: 'https_required',
          title,
          message: 'Open ScopeMCP over HTTPS to finish first setup.',
          fixes: ['Use the HTTPS URL shown in the Cloudflare dashboard.'],
        });
      }
      let app = pendingApps.get(origin);
      if (!app) {
        app = createApp({ ...deps, sessionCaps, publicBaseUrl: origin, pinOriginOnSetup: true });
        pendingApps.set(origin, app);
        if (pendingApps.size > 8) {
          const oldest = pendingApps.keys().next();
          if (!oldest.done) pendingApps.delete(oldest.value);
        }
      }
      return app.fetch(request);
    },
  };
}
