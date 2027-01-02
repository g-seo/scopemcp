import { type ReactNode, useEffect, useState } from 'react';
import {
  type AdapterStatus,
  api,
  type GatewayStatus,
  isAdapterAvailable,
  loadSession,
  saveErrorMessage,
  serviceName,
} from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { ResourceLabel, Separator } from '../components/ResourceLabel.js';
import {
  descendantsLabel,
  type ScopeNode,
  ScopePicker,
  type ScopeRuleInput,
  type ScopeTree,
} from '../components/ScopePicker.js';

const BINDING_LABELS = {
  anthropic_session: 'Claude conversation',
  openai_session: 'ChatGPT conversation',
  profile_url: 'Profile URL',
  signed_token: 'Signed session code',
};
const PROFILE_HINT =
  'Profile URLs have the form /mcp/p/<slug>. Only OAuth clients that support the RFC 8707 resource parameter can connect.';
const SIGNED_HINT =
  'Send this code as the session_token argument when you call MCP tools. Keep the code as private as a password.';
const SLUG_PATTERN = String.raw`[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?`;
const INVALID_SLUG =
  'A slug can contain only lowercase letters, digits, and hyphens, and must start and end with a lowercase letter or digit.';
const SAVE_ERROR = 'Cannot save. Try again.';
const SLUG_TAKEN =
  'This slug is already in use. If the profile was revoked, reactivate it with Edit scope in the list below.';
const HOST_EDIT_HINT =
  'Edit the scope of a Claude or ChatGPT conversation, for Notion and Google Drive together, through the setup link (scope_setup) from that conversation.';

/** A stored rule row from GET /api/sessions. Only adapterId, selector and displayLabel are sent. */
type Rule = ScopeRuleInput & { id: string };
type Session = {
  id: string;
  label: string;
  bindingKind: keyof typeof BINDING_LABELS;
  status: string;
  profileUrl?: string;
  clientBound?: boolean;
  rules: Rule[];
};

async function listSessions() {
  const [response, status] = await Promise.all([
    api<{ sessions: Session[] }>('/api/sessions'),
    api<GatewayStatus>('/api/status'),
  ]);
  if (response.status !== 200 || status.status !== 200) throw new Error('Sessions unavailable');
  return { sessions: response.data.sessions, adapters: status.data.adapters };
}

/** The fields of a stored rule that a save accepts, without row metadata. */
function ruleInput({ adapterId, selector, displayLabel }: Rule): ScopeRuleInput {
  return { adapterId, selector, displayLabel };
}

/**
 * Identifies an editor by its session and stored rules. When a reload brings different stored
 * rules, for example after a rule was revoked in another tab, the editor starts over from them
 * instead of saving a stale selection that would restore the revoked access.
 */
function editorKey(session: Session) {
  return JSON.stringify([session.id, session.rules.map((rule) => [rule.id, ruleInput(rule)])]);
}

class SaveError extends Error {
  constructor(readonly code: string | undefined) {
    super('save failed');
  }
}

function sessionPath(session: Session) {
  return `/api/sessions/${encodeURIComponent(session.id)}`;
}

export function SessionsPage() {
  const [sessions, setSessions] = useState<Session[]>();
  const [adapters, setAdapters] = useState<AdapterStatus[]>([]);
  const [csrfToken, setCsrfToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [slug, setSlug] = useState('');
  const [profileLabel, setProfileLabel] = useState('');
  const [signedLabel, setSignedLabel] = useState('');
  const [createdUrl, setCreatedUrl] = useState('');
  const [createdCode, setCreatedCode] = useState<{ id: string; token: string }>();
  const [codes, setCodes] = useState(new Map<string, string>());
  const [editing, setEditing] = useState('');

  useEffect(() => {
    async function load() {
      const session = await loadSession();
      if (!session) return;
      setCsrfToken(session.csrfToken);
      await reload();
    }
    load().catch(() => setError('Cannot load conversation scopes.'));
  }, []);

  async function reload() {
    const loaded = await listSessions();
    setSessions(loaded.sessions);
    setAdapters(loaded.adapters);
  }

  async function run<T>(
    action: () => Promise<T>,
    failure = 'Cannot complete this action. Refresh the page.',
  ) {
    setBusy(true);
    setError('');
    try {
      return await action();
    } catch (error) {
      setError(error instanceof SaveError ? saveErrorMessage(error.code) : failure);
      return null;
    } finally {
      setBusy(false);
    }
  }

  function browse(adapterId: string, url: string) {
    return run(
      async () => {
        const response = await api<ScopeTree>('/api/sessions/browse', {
          method: 'POST',
          body: { adapterId, url },
          csrfToken,
        });
        if (response.status !== 200) throw new Error();
        return response.data;
      },
      adapterId === 'gdrive'
        ? 'Cannot load Google Drive items. Check the URL and your access.'
        : 'Cannot load Notion pages. Check the URL and your access.',
    );
  }

  function search(adapterId: string, query: string) {
    return run(async () => {
      const { status, data } = await api<{ results: ScopeNode[] }>('/api/sessions/search', {
        method: 'POST',
        body: { adapterId, query },
        csrfToken,
      });
      if (status !== 200) throw new Error();
      return data.results;
    }, 'Cannot search this service. Check your access and try again.');
  }

  async function createProfile(rules: ScopeRuleInput[]) {
    if (!new RegExp(`^${SLUG_PATTERN}$`).test(slug)) {
      setError(INVALID_SLUG);
      return;
    }
    await run(async () => {
      const label = profileLabel.trim();
      const { status, data } = await api<{ mcpUrl: string; error?: string }>('/api/profiles', {
        method: 'POST',
        body: { slug, ...(label && { label }), rules },
        csrfToken,
      });
      // Drive verification can also return HTTP 409, so only slug_taken means a taken slug.
      if (status === 409 && data.error === 'slug_taken') {
        setError(SLUG_TAKEN);
        return;
      }
      if (status === 400 && data.error === 'invalid_slug') {
        setError(INVALID_SLUG);
        return;
      }
      if (status !== 201) throw new SaveError(data.error);
      setCreatedUrl(data.mcpUrl);
      setSlug('');
      setProfileLabel('');
      await reload();
    }, SAVE_ERROR);
  }

  async function createSigned(rules: ScopeRuleInput[]) {
    await run(async () => {
      const label = signedLabel.trim();
      const { status, data } = await api<{ id: string; sessionToken: string; error?: string }>(
        '/api/signed-sessions',
        {
          method: 'POST',
          body: { ...(label && { label }), rules },
          csrfToken,
        },
      );
      if (status !== 201) throw new SaveError(data.error);
      setCreatedCode({ id: data.id, token: data.sessionToken });
      setSignedLabel('');
      await reload();
    }, SAVE_ERROR);
  }

  async function mutate(path: string, body?: object, onSuccess?: () => void) {
    await run(async () => {
      const { status, data } = await api<{ error?: string }>(path, {
        method: 'POST',
        body,
        csrfToken,
      });
      if (status !== 200) throw body ? new SaveError(data.error) : new Error();
      onSuccess?.();
      await reload();
    });
  }

  function revoke(session: Session, rule?: Rule) {
    if (!window.confirm(rule ? 'Revoke this rule?' : 'Revoke all scopes of this session?')) return;
    const base = sessionPath(session);
    if (rule) return mutate(`${base}/rules/${encodeURIComponent(rule.id)}/revoke`);
    return mutate(`${base}/revoke`, undefined, () => {
      if (editing === session.id) setEditing('');
      if (createdCode?.id === session.id) setCreatedCode(undefined);
      setCodes((current) => {
        const next = new Map(current);
        next.delete(session.id);
        return next;
      });
    });
  }

  function resetClient(session: Session) {
    if (
      window.confirm(
        'Reset the connected OAuth client? The next client that uses this session code claims the session.',
      )
    ) {
      return mutate(`${sessionPath(session)}/reset-client`);
    }
  }

  function showCode(session: Session) {
    return run(async () => {
      const { status, data } = await api<{ sessionToken: string }>(
        `${sessionPath(session)}/token`,
        { csrfToken },
      );
      if (status !== 200) throw new Error();
      setCodes((current) => new Map(current).set(session.id, data.sessionToken));
    });
  }

  return (
    <main>
      <h1>Conversation scopes</h1>
      <p className="muted">Review, edit and revoke what each conversation or client can read.</p>
      {error && <p role="alert">{error}</p>}
      {!error && !sessions && (
        <p role="status" className="loading">
          Loading
        </p>
      )}
      {sessions && (
        <>
          <CreateCard
            title="Create Profile URL"
            summary="For local clients, one URL for each task."
          >
            <p>{PROFILE_HINT}</p>
            <label className="field">
              Slug
              <input
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                maxLength={64}
                disabled={busy}
              />
            </label>
            <label className="field">
              Name (optional)
              <input
                value={profileLabel}
                onChange={(event) => setProfileLabel(event.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>
            <ScopePicker
              key={createdUrl}
              adapters={adapters}
              browse={browse}
              search={search}
              onSave={createProfile}
              saveLabel="Create Profile URL"
              disabled={busy}
            />
            {createdUrl && (
              <div className="created">
                <p>Profile URL created. Add it to your client as a remote MCP server.</p>
                <div className="copy-row">
                  <code>{createdUrl}</code>
                  <CopyButton key={createdUrl} value={createdUrl} label="Copy URL" />
                </div>
              </div>
            )}
          </CreateCard>
          <CreateCard
            title="Create signed session"
            summary="For clients that can send a session code with each tool call."
          >
            <label className="field">
              Name (optional)
              <input
                value={signedLabel}
                onChange={(event) => setSignedLabel(event.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>
            <ScopePicker
              key={createdCode?.id ?? ''}
              adapters={adapters}
              browse={browse}
              search={search}
              onSave={createSigned}
              saveLabel="Create signed session"
              disabled={busy}
            />
            {createdCode && (
              <div className="created">
                <SignedCode token={createdCode.token} />
              </div>
            )}
          </CreateCard>
        </>
      )}
      {sessions?.length === 0 && (
        <p className="empty">
          No sessions are set up. A conversation appears here after you save its scope from Claude
          or ChatGPT.
        </p>
      )}
      {sessions?.map((session) => {
        const { bindingKind, profileUrl } = session;
        const active = session.status === 'active';
        const code = codes.get(session.id);
        return (
          <section key={session.id}>
            <div className="card-header">
              <h2>{session.label}</h2>
              <div className="badges">
                <span className="badge">{BINDING_LABELS[bindingKind] ?? bindingKind}</span>
                <Separator />
                <span className={`badge ${active ? 'success' : 'danger'}`}>
                  {active ? 'Active' : 'Revoked'}
                </span>
              </div>
            </div>
            {bindingKind === 'profile_url' && profileUrl && (
              <div className="copy-row">
                <code>{profileUrl}</code>
                <CopyButton value={profileUrl} label="Copy URL" />
              </div>
            )}
            {bindingKind === 'profile_url' && session.status === 'revoked' && (
              <p>
                {
                  'This profile was revoked. You cannot create a new profile with the same slug. Save its scope again in Edit scope to reactivate it.'
                }
              </p>
            )}
            {bindingKind === 'signed_token' && (
              <>
                <div className="actions">
                  <span className="muted">
                    {session.clientBound
                      ? 'Connected to an OAuth client'
                      : 'No OAuth client connected'}
                  </span>
                  {active && (
                    <button
                      className="small"
                      type="button"
                      disabled={busy}
                      onClick={() => showCode(session)}
                    >
                      Show session code
                    </button>
                  )}
                  {session.clientBound && (
                    <button
                      className="small"
                      type="button"
                      disabled={busy}
                      onClick={() => resetClient(session)}
                    >
                      Reset client binding
                    </button>
                  )}
                </div>
                {code && (
                  <div className="created">
                    <SignedCode token={code} />
                  </div>
                )}
              </>
            )}
            {session.rules.length === 0 && <p className="muted">No page scopes.</p>}
            <ul className="rows">
              {session.rules.map((rule) => (
                <li key={rule.id}>
                  <ResourceLabel
                    service={serviceName(rule.adapterId, adapters)}
                    title={rule.displayLabel}
                    resourceId={rule.selector.resourceId}
                  >
                    {rule.selector.includeDescendants && ` · ${descendantsLabel(rule.adapterId)}`}
                    {!isAdapterAvailable(adapters.find(({ id }) => id === rule.adapterId)) && (
                      <>
                        {' '}
                        <span className="badge warning">
                          Unavailable (paused until the service is reconnected)
                        </span>
                      </>
                    )}
                  </ResourceLabel>{' '}
                  <button
                    className="small danger"
                    type="button"
                    aria-label={`Revoke this rule: ${rule.displayLabel || rule.selector.resourceId}`}
                    disabled={busy || editing === session.id}
                    onClick={() => revoke(session, rule)}
                  >
                    Revoke this rule
                  </button>
                </li>
              ))}
            </ul>
            {(bindingKind === 'anthropic_session' || bindingKind === 'openai_session') && (
              <p className="muted">{HOST_EDIT_HINT}</p>
            )}
            <div className="actions">
              {(bindingKind === 'profile_url' || bindingKind === 'signed_token') && (
                <button
                  type="button"
                  disabled={busy}
                  aria-expanded={editing === session.id}
                  onClick={() => setEditing(editing === session.id ? '' : session.id)}
                >
                  {editing === session.id ? 'Close scope editor' : 'Edit scope'}
                </button>
              )}
              {active && (
                <button
                  className="danger end"
                  type="button"
                  disabled={busy}
                  onClick={() => revoke(session)}
                >
                  Revoke entire session
                </button>
              )}
            </div>
            {editing === session.id && (
              <div className="editor">
                {!active && <p>Saving a scope reactivates the session.</p>}
                <ScopePicker
                  key={editorKey(session)}
                  adapters={adapters}
                  browse={browse}
                  search={search}
                  initialRules={session.rules.map(ruleInput)}
                  onSave={(rules) =>
                    mutate(`${sessionPath(session)}/rules`, { rules }, () => setEditing(''))
                  }
                  saveLabel="Save scope"
                  disabled={busy}
                />
              </div>
            )}
          </section>
        );
      })}
    </main>
  );
}

/** A creation form that stays closed so the existing sessions are visible first. */
function CreateCard({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  return (
    <section className="create-card">
      <details>
        <summary>
          <h2>{title}</h2>
          <span className="muted">{summary}</span>
        </summary>
        <div className="create-body">{children}</div>
      </details>
    </section>
  );
}

function SignedCode({ token }: { token: string }) {
  return (
    <>
      <p>{SIGNED_HINT}</p>
      <div className="copy-row">
        <code>{token}</code>
        <CopyButton key={token} value={token} label="Copy session code" />
      </div>
    </>
  );
}
