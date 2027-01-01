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
import { isPlainObject } from './selector.js';
import { SessionResolver } from './session-resolver.js';
import {
  createScopedUpstreamInvoker,
  UpstreamAccessError,
  type UpstreamAccountPin,
  type UpstreamToolTransport,
} from './upstream-transport.js';

export const ACCESS_DENIED_OR_NOT_FOUND = 'ACCESS_DENIED_OR_NOT_FOUND';
export const SCOPE_EXPANSION_HINT =
  'If the user wants this conversation to read it, call scope_request_expansion to ask the user for approval.';
export const OPAQUE_ERROR_TEXT = `${ACCESS_DENIED_OR_NOT_FOUND}: ${SCOPE_EXPANSION_HINT}`;
export const OPAQUE_ERROR = {
  content: [{ type: 'text', text: OPAQUE_ERROR_TEXT }],
  isError: true,
} as const;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** Selector-valid non-UUID ID shape, such as a Google Drive file, folder or shared drive ID. */
const VERBATIM_ID = /^[A-Za-z0-9_-]{10,128}$/;
/** Keys under which an upstream response names a resource ID (Drive MCP metadata and results). */
const UPSTREAM_ID_KEYS = new Set(['id', 'fileId', 'parentId', 'sharedDriveId', 'targetId']);
const MAX_OBSERVED_IDS = 10_000;

/**
 * A base64url-encoded JSON object or array is a token format, including objects with whitespace
 * before or after '{'. A non-JSON ID such as 'eyJanuary1' is unaffected.
 */
function isEncodedJson(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  const text = Buffer.from(value, 'base64url')
    .toString('utf8')
    .replace(/^\uFEFF/, '');
  if (!/^[\t\n\r ]*[{[]/.test(text)) return false;
  try {
    const decoded: unknown = JSON.parse(text);
    return decoded !== null && typeof decoded === 'object';
  } catch {
    return false;
  }
}

/** Recognizable credential formats that must never be stored verbatim, even when verified. */
function isTokenLike(value: string): boolean {
  return (
    value.toLowerCase() === 'root' ||
    /^scp_/i.test(value) ||
    /^smcp_(?:at|rt|cs)_/i.test(value) ||
    /^ya29/i.test(value) ||
    /^1\/\//.test(value) ||
    isEncodedJson(value) ||
    value.includes('.') ||
    /^[a-f0-9]{32,}$/i.test(value)
  );
}

/** Whether a verified non-UUID target may be stored verbatim: an ID shape, not a token. */
function isVerbatimId(value: string): boolean {
  return VERBATIM_ID.test(value) && !isTokenLike(value);
}

/**
 * Collects verification evidence from one successful MCP tool result, already unwrapped from
 * JSON-RPC by UpstreamTransport. The evidence boundary has two separate steps:
 *
 * 1. Envelope decoding. Use structuredContent when it is a JSON object or array. Otherwise parse
 *    each direct content[] entry with type 'text' once as JSON. Failed results, malformed
 *    envelopes, malformed JSON, plain text, scalars and non-text blocks give no evidence.
 * 2. Resource extraction. From the decoded value, a record or an array of records, take the exact
 *    string values under UPSTREAM_ID_KEYS, the IDs in a search result's files[] records, and
 *    shortcutDetails.targetId. No other field is read and no nested string is decoded again, so
 *    text such as description, fileContent, commentThreads or titles cannot supply evidence.
 *
 * A bearer token or a title never appears in these positions, whatever its shape.
 */
function collectUpstreamIds(result: unknown, ids: Set<string>): void {
  if (!isPlainObject(result) || result.isError === true) return;
  const { structuredContent, content } = result;
  if (isPlainObject(structuredContent) || Array.isArray(structuredContent)) {
    collectResources(structuredContent, ids, 0);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(block.text);
    } catch {
      continue;
    }
    collectResources(decoded, ids, 0);
  }
}

function collectResources(value: unknown, ids: Set<string>, depth: number): void {
  if (depth > 2 || ids.size >= MAX_OBSERVED_IDS) return;
  if (Array.isArray(value)) {
    for (const item of value) if (isPlainObject(item)) collectResources(item, ids, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of UPSTREAM_ID_KEYS) {
    const id = value[key];
    if (typeof id === 'string' && ids.size < MAX_OBSERVED_IDS) ids.add(id);
  }
  const shortcut = value.shortcutDetails;
  if (isPlainObject(shortcut) && typeof shortcut.targetId === 'string') ids.add(shortcut.targetId);
  if (depth === 0 && Array.isArray(value.files)) collectResources(value.files, ids, depth + 1);
}

/**
 * Audit logs keep UUIDs as before. Other targets are stored verbatim only when the caller verified
 * them (a live ALLOW backed by upstream evidence, or a revoked stored rule) and they have a
 * selector-valid ID shape that is not 'root' or a known token format (D8).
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
  if (verified && (decision === 'ALLOW' || decision === 'REVOKED') && isVerbatimId(targetId)) {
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
  accountPin,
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
   * A function is called when the payload is delivered, so grants revoked while the upstream
   * request was in flight no longer unmask references. When omitted, the rules are read from
   * the database for this user and session at delivery.
   */
  sessionRules?: readonly ScopeRule[] | (() => readonly ScopeRule[]);
  transport: UpstreamToolTransport;
  sessionCaps: SessionCapabilityBag;
  /**
   * Pins every upstream invocation of this call to one account (D7). The pin is checked again
   * after the adapter finishes, so a mid-call account switch always ends in an opaque DENY.
   */
  accountPin?: UpstreamAccountPin;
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
  /** IDs named by successful upstream responses during this call only. */
  const observedIds = new Set<string>();

  if (spec && allowedActions.includes(spec.action)) {
    try {
      const scoped = createScopedUpstreamInvoker({
        adapter,
        userId,
        allowedActions,
        transport,
        ...(accountPin === undefined ? {} : { pin: accountPin }),
      });
      const upstream: typeof scoped = {
        async invoke(name, upstreamArgs) {
          const result = await scoped.invoke(name, upstreamArgs);
          collectUpstreamIds(result, observedIds);
          return result;
        },
      };
      const outcome = await adapter.executeTool({
        toolName,
        args,
        rules,
        allowedActions,
        upstream,
        sessionCaps,
      });
      ({ targetId, reasonCode } = outcome);
      // An adapter may swallow a failed invocation (for example partial search results), so the
      // account must still match before any payload or audit evidence is accepted.
      accountPin?.assert();
      if (outcome.decision === 'ALLOW') {
        try {
          const payload = outcome.sanitizedPayload;
          const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
          if (serialized === undefined) {
            reasonCode = 'SERIALIZATION_ERROR';
          } else {
            const grants = collectCrossServiceGrants(
              (typeof sessionRules === 'function' ? sessionRules() : sessionRules) ??
                new SessionResolver(db).lookupById(userId, sessionId)?.rules ??
                [],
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
    // A target is verified only by a delivered ALLOW whose exact ID a successful upstream
    // response named during this call; the adapter's word or the request arguments are not enough.
    targetIdVerified:
      text !== undefined && typeof targetId === 'string' && observedIds.has(targetId),
    latencyMs: Math.round(performance.now() - started),
  });
  return text === undefined
    ? { content: OPAQUE_ERROR.content.map((item) => ({ ...item })), isError: true }
    : { content: [{ type: 'text', text }], isError: false };
}
