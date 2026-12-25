import type {
  JsonObject,
  ScopeAdapter,
  ScopeRule,
  SessionCapabilityBag,
} from '@scopemcp/adapter-sdk';
import type { Database } from './db/client.js';
import { auditLogs } from './db/schema.js';
import {
  createScopedUpstreamInvoker,
  UpstreamAccessError,
  type UpstreamToolTransport,
} from './upstream-transport.js';

export const ACCESS_DENIED_OR_NOT_FOUND = 'ACCESS_DENIED_OR_NOT_FOUND';
export const OPAQUE_ERROR = {
  content: [{ type: 'text', text: ACCESS_DENIED_OR_NOT_FOUND }],
  isError: true,
} as const;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function writeAuditLog(
  db: Pick<Database, 'insert'>,
  entry: Omit<typeof auditLogs.$inferInsert, 'id'>,
) {
  const {
    ts,
    userId,
    sessionId,
    adapterId,
    tool,
    action,
    targetId,
    decision,
    reasonCode,
    latencyMs,
  } = entry;
  db.insert(auditLogs)
    .values({
      ts,
      userId,
      sessionId,
      adapterId,
      tool,
      action,
      targetId: targetId && UUID.test(targetId) ? targetId : null,
      decision,
      reasonCode: /^[A-Z][A-Z0-9_]{0,63}$/.test(reasonCode) ? reasonCode : 'UNSPECIFIED',
      latencyMs,
    })
    .run();
}

export async function runAdapterTool({
  db,
  now,
  adapter,
  toolName,
  args,
  userId,
  sessionId,
  rules,
  transport,
  sessionCaps,
}: {
  db: Database;
  now: () => number;
  adapter: ScopeAdapter;
  toolName: string;
  args: JsonObject;
  userId: string;
  sessionId: string;
  rules: ScopeRule[];
  transport: UpstreamToolTransport;
  sessionCaps: SessionCapabilityBag;
}) {
  const started = performance.now();
  const ts = now();
  const spec = adapter.manifest.exposedTools.find(({ name }) => name === toolName);
  const allowedActions = [...new Set(rules.flatMap(({ actions }) => actions))];
  let reasonCode = spec ? 'ACTION_NOT_ALLOWED' : 'UNKNOWN_TOOL';
  let targetId: string | null | undefined;
  let text: string | undefined;

  if (spec && allowedActions.includes(spec.action)) {
    try {
      const upstream = createScopedUpstreamInvoker({ adapter, userId, allowedActions, transport });
      const outcome = await adapter.executeTool({
        toolName,
        args,
        rules,
        allowedActions,
        upstream,
        sessionCaps,
      });
      ({ targetId, reasonCode } = outcome);
      if (outcome.decision === 'ALLOW') {
        try {
          const payload = outcome.sanitizedPayload;
          text = typeof payload === 'string' ? payload : JSON.stringify(payload);
          if (text === undefined) reasonCode = 'SERIALIZATION_ERROR';
        } catch {
          reasonCode = 'SERIALIZATION_ERROR';
        }
      }
    } catch (error) {
      reasonCode = error instanceof UpstreamAccessError ? error.code : 'ADAPTER_ERROR';
    }
  }

  writeAuditLog(db, {
    ts,
    userId,
    sessionId,
    adapterId: adapter.manifest.id,
    tool: spec?.name ?? 'unknown',
    action: spec?.action ?? 'admin',
    decision: text === undefined ? 'DENY' : 'ALLOW',
    reasonCode,
    targetId,
    latencyMs: Math.round(performance.now() - started),
  });
  return text === undefined
    ? { content: OPAQUE_ERROR.content.map((item) => ({ ...item })), isError: true }
    : { content: [{ type: 'text', text }], isError: false };
}
