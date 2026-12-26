import { createHash } from 'node:crypto';
import type {
  JsonObject,
  ScopeAdapter,
  ScopeRule,
  SessionCapabilityBag,
} from '@scopemcp/adapter-sdk';
import {
  collectCrossServiceGrants,
  foreignServices,
  maskCrossServiceValue,
} from './cross-service-masking.js';
import type { Database } from './db/client.js';
import { auditLogs } from './db/schema.js';
import { SessionResolver } from './session-resolver.js';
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
/**
 * Google Drive ID shapes that may be stored verbatim once verified. Random bearer tokens are
 * base64url too, so the shape alone cannot tell them apart. Short IDs (10 to 21 characters,
 * below a 128-bit credential such as randomToken(16)) are accepted. Longer values must match a
 * known Drive ID family: shared drives start with 0A, legacy files with 0B, and current
 * files, folders and documents start with 1 and are 33 or 44 characters long.
 */
const SHORT_DRIVE_ID = /^[A-Za-z0-9_-]{10,21}$/;
const LONG_DRIVE_ID =
  /^(?:1[A-Za-z0-9_-]{32}|1[A-Za-z0-9_-]{43}|0B[A-Za-z0-9_-]{26}|0A[A-Za-z0-9_-]{17}|0A[A-Za-z0-9_-]{42})$/;

/** Recognizable credential formats that must never be stored verbatim, even when verified. */
function isTokenLike(value: string): boolean {
  return (
    value.toLowerCase() === 'root' ||
    /^scp_/i.test(value) ||
    /^smcp_(?:at|rt|cs)_/i.test(value) ||
    /^ya29/i.test(value) ||
    /^1\/\//.test(value) ||
    /^eyJ/.test(value) ||
    value.includes('.') ||
    /^[a-f0-9]{32,}$/i.test(value)
  );
}

/** Whether a non-UUID target may be stored verbatim: a verified, non-token Drive ID shape. */
function isVerbatimDriveId(value: string): boolean {
  return (
    (SHORT_DRIVE_ID.test(value) || LONG_DRIVE_ID.test(value)) &&
    /[0-9]/.test(value) &&
    /[A-Za-z]/.test(value) &&
    !isTokenLike(value)
  );
}

/**
 * Audit logs keep UUIDs as before. Other targets are stored verbatim only when the caller verified
 * them (live ALLOW or a revoked rule) and they look like Drive IDs, not titles or tokens (D8).
 * Everything else becomes a non-reversible '<adapterId>:sha256:<16hex>' reference.
 */
export function auditTargetId(
  adapterId: string,
  targetId: string | null | undefined,
  decision: (typeof auditLogs.$inferInsert)['decision'],
  verified: boolean,
): string | null {
  if (targetId === null || targetId === undefined || targetId === '') return null;
  if (UUID.test(targetId)) return targetId;
  if (verified && (decision === 'ALLOW' || decision === 'REVOKED') && isVerbatimDriveId(targetId)) {
    return targetId;
  }
  return `${adapterId}:sha256:${createHash('sha256').update(targetId).digest('hex').slice(0, 16)}`;
}

export function writeAuditLog(
  db: Pick<Database, 'insert'>,
  entry: Omit<typeof auditLogs.$inferInsert, 'id'> & {
    /** True only when the target was confirmed live or by a stored rule. Defaults to false. */
    targetIdVerified?: boolean;
  },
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
    targetIdVerified = false,
  } = entry;
  db.insert(auditLogs)
    .values({
      ts,
      userId,
      sessionId,
      adapterId,
      tool,
      action,
      targetId: auditTargetId(adapterId, targetId, decision, targetIdVerified === true),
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
  rules: providedRules,
  sessionRules,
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
  /** This adapter's rules for the session. Other adapters' or sessions' rules are ignored. */
  rules: ScopeRule[];
  /**
   * Every active rule of the session, across adapters, used only for cross-service masking.
   * When omitted, the rules are read from the database for this user and session.
   */
  sessionRules?: readonly ScopeRule[];
  transport: UpstreamToolTransport;
  sessionCaps: SessionCapabilityBag;
}) {
  const started = performance.now();
  const ts = now();
  const adapterId = adapter.manifest.id;
  const rules = providedRules.filter(
    (rule) => rule.adapterId === adapterId && rule.sessionId === sessionId,
  );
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
          const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
          if (serialized === undefined) {
            reasonCode = 'SERIALIZATION_ERROR';
          } else {
            const grants = collectCrossServiceGrants(
              sessionRules ?? new SessionResolver(db).lookupById(userId, sessionId)?.rules ?? [],
              sessionId,
            );
            const services = foreignServices(adapterId);
            const masked = maskCrossServiceValue(
              typeof payload === 'string' ? payload : JSON.parse(serialized),
              services,
              grants,
            );
            const output = typeof masked === 'string' ? masked : JSON.stringify(masked);
            if (typeof output === 'string') text = output;
            else reasonCode = 'SERIALIZATION_ERROR';
          }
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
    adapterId,
    tool: spec?.name ?? 'unknown',
    action: spec?.action ?? 'admin',
    decision: text === undefined ? 'DENY' : 'ALLOW',
    reasonCode,
    targetId,
    // Only a live ALLOW whose payload was delivered verifies an adapter-normalized target.
    targetIdVerified: text !== undefined && typeof targetId === 'string',
    latencyMs: Math.round(performance.now() - started),
  });
  return text === undefined
    ? { content: OPAQUE_ERROR.content.map((item) => ({ ...item })), isError: true }
    : { content: [{ type: 'text', text }], isError: false };
}
