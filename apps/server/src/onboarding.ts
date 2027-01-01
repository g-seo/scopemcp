import { schema } from '@scopemcp/core';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { GatewayContext } from './app.js';
import { isAdapterAvailable, rejectBearer, requireHumanSession } from './control-plane.js';
import { profileResource } from './oauth.js';

const { onboardingMilestones, workSessions } = schema;
export type OnboardingMilestone = 'tools_list' | 'tools_call';

export function recordOnboardingMilestone(
  ctx: GatewayContext,
  { userId, clientId }: { userId: string; clientId: string },
  milestone: OnboardingMilestone,
) {
  ctx.db
    .insert(onboardingMilestones)
    .values({ userId, milestone, clientId, firstSeenAt: ctx.now() })
    .onConflictDoNothing()
    .run();
}

export function registerOnboardingRoutes(app: Hono, ctx: GatewayContext) {
  app.get('/api/onboarding', rejectBearer, requireHumanSession(ctx, { csrf: false }), (c) => {
    const { userId } = c.get('humanSession');
    const milestones = ctx.db
      .select({ milestone: onboardingMilestones.milestone })
      .from(onboardingMilestones)
      .where(eq(onboardingMilestones.userId, userId))
      .all();
    const profile = ctx.db
      .select({ externalKey: workSessions.externalKey })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.userId, userId),
          eq(workSessions.bindingKind, 'profile_url'),
          eq(workSessions.status, 'active'),
          isNotNull(workSessions.externalKey),
        ),
      )
      .orderBy(desc(workSessions.updatedAt), desc(workSessions.id))
      .get();

    return c.json({
      mcpUrl: ctx.mcpResource,
      profileUrl: profile?.externalKey ? profileResource(ctx, profile.externalKey) : null,
      steps: {
        signIn: isAdapterAvailable(ctx, userId, 'notion'),
        connectClient: milestones.some(({ milestone }) => milestone === 'tools_list'),
        tryIt: milestones.some(({ milestone }) => milestone === 'tools_call'),
      },
    });
  });
}
