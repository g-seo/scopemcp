import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@scopemcp/core';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { startMockNotionUpstream } from '../../../packages/core/test/support/mock-notion-upstream.js';
import {
  BASE,
  conversationCall,
  human,
  json,
  loginOtherHuman,
  makeApp,
  mcp,
  mcpAt,
  registerClient,
  seedNotion,
  setupAdmin,
  TOOLS_LIST,
  tokensFor,
  upstreamDispatcher,
} from './helpers.js';

it('exposes owner-scoped, persistent milestones only to a signed-in browser', async () => {
  const mock = await startMockNotionUpstream({ http: false });
  const dir = mkdtempSync(join(tmpdir(), 'scopemcp-onboarding-'));
  const options = {
    dbPath: join(dir, 'gateway.db'),
    fetch: upstreamDispatcher({ notion: mock }).fetch,
  };
  let app = makeApp(options);
  const mcpUrl = `${BASE}/mcp`;
  const owner = setupAdmin(app);
  seedNotion(app, mock, Date.now());
  const other = loginOtherHuman(app);

  async function status(user = owner) {
    const response = await app.fetch('/api/onboarding', human(user, { method: 'GET' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return response.json();
  }

  const pending = { signIn: true, connectClient: false, tryIt: false };
  const initial = { mcpUrl, profileUrl: null, steps: pending };

  try {
    const noCookie = await app.fetch('/api/onboarding');
    expect(noCookie.status).toBe(401);
    expect(noCookie.headers.get('Cache-Control')).toBe('no-store');
    expect(await status()).toEqual(initial);

    const registered = await registerClient(app.fetch);
    const { tokens } = await tokensFor(app.fetch, owner, mcpUrl, registered);
    const token = tokens.access_token;
    expect(await status()).toEqual(initial);

    for (const user of [owner, undefined]) {
      const denied = await app.fetch(
        '/api/onboarding',
        human(user, { method: 'GET', bearer: token }),
      );
      expect(denied.status).toBe(403);
      expect(denied.headers.get('Cache-Control')).toBe('no-store');
    }
    expect((await app.fetch('/mcp', json(TOOLS_LIST))).status).toBe(401);
    expect((await mcp(app.fetch, 'bad-token', TOOLS_LIST)).status).toBe(401);
    expect((await mcp(app.fetch, token, { jsonrpc: '2.0', method: 'tools/list' })).status).toBe(
      202,
    );
    await mcp(app.fetch, token, { ...TOOLS_LIST, id: {} });
    await mcp(app.fetch, token, { ...TOOLS_LIST, params: [] });
    await mcp(app.fetch, token, { ...TOOLS_LIST, method: 'tools/call', params: {} });
    expect(await status()).toEqual(initial);

    const otherLogin = await tokensFor(app.fetch, other, mcpUrl);
    expect((await mcp(app.fetch, otherLogin.tokens.access_token, TOOLS_LIST)).status).toBe(200);
    await conversationCall(app.fetch, otherLogin.tokens.access_token, undefined, 'scope_status');
    expect(await status(other)).toEqual({
      mcpUrl,
      profileUrl: null,
      steps: { signIn: false, connectClient: true, tryIt: true },
    });
    expect(await status()).toEqual(initial);

    const profileUrl = `${mcpUrl}/p/current-profile`;
    for (const [user, slug, updatedAt, profileStatus] of [
      [owner, 'old-profile', 1, 'active'],
      [owner, 'current-profile', 2, 'active'],
      [owner, 'revoked-profile', 3, 'revoked'],
      [other, 'other-profile', 4, 'active'],
    ] as const) {
      app.db
        .insert(schema.workSessions)
        .values({
          userId: user.id,
          id: slug,
          label: slug,
          bindingKind: 'profile_url',
          externalKey: slug,
          status: profileStatus,
          createdAt: updatedAt,
          updatedAt,
        })
        .run();
    }
    expect(await status()).toEqual({ ...initial, profileUrl });
    const profileLogin = await tokensFor(app.fetch, owner, profileUrl, registered);
    expect(
      (
        await mcpAt(
          app.fetch,
          '/mcp/p/current-profile',
          profileLogin.tokens.access_token,
          TOOLS_LIST,
        )
      ).status,
    ).toBe(200);
    expect(await status()).toEqual({
      mcpUrl,
      profileUrl,
      steps: { ...pending, connectClient: true },
    });

    await conversationCall(app.fetch, token, undefined, 'scope_status');
    const completed = {
      mcpUrl,
      profileUrl,
      steps: { ...pending, connectClient: true, tryIt: true },
    };
    expect(await status()).toEqual(completed);

    const rowsForOwner = () =>
      app.db
        .select()
        .from(schema.onboardingMilestones)
        .where(eq(schema.onboardingMilestones.userId, owner.id))
        .orderBy(schema.onboardingMilestones.milestone)
        .all();
    const first = rowsForOwner();
    expect(first.map(({ milestone, clientId }) => [milestone, clientId])).toEqual([
      ['tools_call', registered.clientId],
      ['tools_list', registered.clientId],
    ]);
    await mcp(app.fetch, token, TOOLS_LIST);
    await conversationCall(app.fetch, token, undefined, 'scope_status');
    expect(rowsForOwner()).toEqual(first);

    app.db
      .delete(schema.oauthClients)
      .where(eq(schema.oauthClients.clientId, registered.clientId))
      .run();
    app.db.$client.close();
    app = makeApp(options);
    expect(await status()).toEqual(completed);
    expect(rowsForOwner()).toEqual(first);
  } finally {
    if (app.db.$client.open) app.db.$client.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
