import {
  claimUpstreamOauthState,
  consumeBindTicket,
  type Database,
  decidePendingApproval,
  insertWorkSessionIfAbsent,
  loadVaultKeyring,
  resetSignedSessionClient,
  SessionResolver,
  schema,
  TokenVault,
  type UpstreamCredentials,
} from '../../src/index.js';

const now = 1_700_000_000_000;
const userId = 'owner';
const adapterId = 'notion';
const profile = {
  id: 'profile',
  userId,
  label: 'Profile',
  bindingKind: 'profile_url',
  externalKey: 'profile',
  createdAt: now,
  updatedAt: now,
} satisfies typeof schema.workSessions.$inferInsert;

export const EXPECTED_WRITE_GUARD_RESULTS = {
  credentials: [true, false, false, 'reauth_required', now + 2],
  claim: [true, false, 's1:c1'],
  oauth: [true, false, 0],
  approval: [true, false, 'APPROVED'],
  ticket: [true, false, now],
  session: [true, false, 1],
  reset: [true, false, false, 's1', 'profile'],
  earlyReturn: ['closed', 2],
  rollback: ['rolled back', 0],
};

export function runWriteGuardScenarios(db: Database): Record<string, unknown> {
  const { users, oauthClients, workSessions, bindTickets, approvalRequests, upstreamOauthStates } =
    schema;
  db.insert(users)
    .values({ id: userId, email: 'owner@example.com', passwordHash: 'test', createdAt: now })
    .run();
  db.insert(oauthClients)
    .values(
      ['c1', 'c2'].map((clientId) => ({
        clientId,
        clientName: clientId,
        redirectUris: [],
        authMethod: 'none',
        createdAt: now,
      })),
    )
    .run();

  const signed = { ...profile, id: 's1', externalKey: 's1', bindingKind: 'signed_token' } as const;
  db.insert(workSessions).values(signed).run();
  const signedKey = () =>
    db
      .select({ key: workSessions.externalKey })
      .from(workSessions)
      .all()
      .find((row) => row.key?.startsWith('s1'))?.key;
  const sessions = new SessionResolver(db);
  const claim = [
    sessions.claimSignedClient(userId, 's1', 'c1', now),
    sessions.claimSignedClient(userId, 's1', 'c2', now),
    signedKey(),
  ];

  const vault = new TokenVault(
    db,
    loadVaultKeyring({
      databasePath: ':memory:',
      env: { VAULT_MASTER_KEY: Buffer.alloc(32, 1).toString('base64') },
    }),
  );
  const tokens: UpstreamCredentials = {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: now + 60_000,
    mcpEndpoint: 'https://example.com/mcp',
    resource: 'https://example.com/mcp',
    tokenEndpoint: 'https://example.com/token',
    scope: null,
    client: { clientId: 'c1', clientSecret: null, authMethod: 'none' },
  };
  vault.saveCredentials(userId, adapterId, tokens, now);
  const version = vault.loadCredentials(userId, adapterId)?.version;
  if (!version) throw new Error('Missing credential version');
  const replaced = vault.replaceCredentials(userId, adapterId, tokens, now + 1, version);
  const stale = vault.replaceCredentials(userId, adapterId, tokens, now + 2, version);
  vault.markReauthRequired(userId, adapterId, now + 2);
  const inactive = vault.replaceCredentials(userId, adapterId, tokens, now + 3);
  const credential = db
    .select({
      status: schema.upstreamCredentials.status,
      updatedAt: schema.upstreamCredentials.updatedAt,
    })
    .from(schema.upstreamCredentials)
    .get();
  const credentials = [replaced, stale, inactive, credential?.status, credential?.updatedAt];

  const state = { userId, adapterId, stateHash: 'state' };
  db.insert(upstreamOauthStates)
    .values({
      ...state,
      keyId: 'default',
      encryptedBlob: 'fixture',
      createdAt: now,
      expiresAt: now + 1,
    })
    .run();
  const oauth = [
    db.transaction((tx) => claimUpstreamOauthState(tx, state)),
    db.transaction((tx) => claimUpstreamOauthState(tx, state)),
    db.select().from(upstreamOauthStates).all().length,
  ];

  const decision = { id: 'approval', now };
  db.insert(approvalRequests)
    .values({
      id: decision.id,
      userId,
      sessionId: signed.id,
      adapterId,
      kind: 'scope_expansion',
      payload: {},
      reason: 'fixture',
      csrfNonce: 'nonce',
      status: 'PENDING',
      createdAt: now,
      expiresAt: now + 1,
    })
    .run();
  const approval = [
    db.transaction((tx) => decidePendingApproval(tx, { ...decision, status: 'APPROVED' })),
    db.transaction((tx) => decidePendingApproval(tx, { ...decision, status: 'DENIED' })),
    db.select({ status: approvalRequests.status }).from(approvalRequests).get()?.status,
  ];

  const binding = { ticketHash: 'ticket', userId, now };
  db.insert(bindTickets)
    .values({
      ticketHash: binding.ticketHash,
      userId,
      bindingKind: profile.bindingKind,
      externalKey: profile.externalKey,
      expiresAt: now + 1,
    })
    .run();
  const ticket = [
    db.transaction((tx) => consumeBindTicket(tx, binding)),
    db.transaction((tx) => consumeBindTicket(tx, binding)),
    db.select({ usedAt: bindTickets.usedAt }).from(bindTickets).get()?.usedAt,
  ];

  const session = [
    db.transaction((tx) => insertWorkSessionIfAbsent(tx, profile)),
    db.transaction((tx) => insertWorkSessionIfAbsent(tx, { ...profile, id: 'duplicate' })),
    db
      .select()
      .from(workSessions)
      .all()
      .filter((row) => row.bindingKind === 'profile_url').length,
  ];

  const resetClient = (id: string) =>
    db.transaction((tx) => resetSignedSessionClient(tx, { userId, id, ts: now }));
  const reset = [
    resetClient('s1'),
    resetClient('profile'),
    resetClient('missing'),
    signedKey(),
    db
      .select()
      .from(workSessions)
      .all()
      .find((row) => row.id === 'profile')?.externalKey,
  ];

  const earlyReturn = [
    db.transaction((tx) => {
      if (!consumeBindTicket(tx, binding)) return 'closed';
      tx.insert(workSessions)
        .values({ ...profile, id: 'unexpected', externalKey: 'unexpected' })
        .run();
      return 'open';
    }),
    db.select().from(workSessions).all().length,
  ];

  const abort = new Error('rolled back');
  try {
    db.transaction((tx) => {
      if (!insertWorkSessionIfAbsent(tx, { ...profile, id: 'rollback', externalKey: 'rollback' })) {
        throw new Error('Expected the guard to win');
      }
      throw abort;
    });
    throw new Error('Expected the transaction to throw');
  } catch (error) {
    if (error !== abort) throw error;
  }
  const rollback = [
    abort.message,
    db
      .select()
      .from(workSessions)
      .all()
      .filter((row) => row.id === 'rollback').length,
  ];
  return { credentials, claim, oauth, approval, ticket, session, reset, earlyReturn, rollback };
}
