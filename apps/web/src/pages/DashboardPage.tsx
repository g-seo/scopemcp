import { useEffect, useState } from 'react';
import { type AdapterStatus, api, type GatewayStatus, type Session } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { Onboarding } from '../components/Onboarding.js';
import { OnboardingChecklist } from '../components/OnboardingChecklist.js';
import { Separator } from '../components/ResourceLabel.js';

type Status = GatewayStatus;

const adapterStatusLabels: Record<string, string> = {
  active: 'Connected',
  not_connected: 'Not connected',
  not_configured: 'Server setup required',
  reauth_required: 'Reauthorization required',
};
const adapterStatusTones: Record<string, string> = {
  active: 'success',
  reauth_required: 'warning',
};

/** The exact OAuth redirect URI to register for the operator's Google Cloud OAuth client. */
export function googleCallbackUrl(publicBaseUrl: string) {
  return `${publicBaseUrl.replace(/\/+$/, '')}/api/adapters/gdrive/callback`;
}

function connected(adapter: AdapterStatus) {
  return adapter.configured && adapter.status !== 'not_connected';
}

function AdapterNotice({
  adapter,
  publicBaseUrl,
}: {
  adapter: AdapterStatus;
  publicBaseUrl: string;
}) {
  if (!adapter.configured) {
    if (adapter.id !== 'gdrive') {
      return <p>The server must configure this service before you can connect it.</p>;
    }
    return (
      <div>
        <p>
          Until setup is complete, Google Drive scopes are paused and ScopeMCP sends no requests to
          Google. Notion keeps working.
        </p>
        <details>
          <summary>Show server setup steps</summary>
          <p>
            To connect Google Drive, create a Google Cloud OAuth client, set both{' '}
            <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> on the server, and
            restart the server.
          </p>
          <p>
            In the OAuth client settings, add this callback URL exactly as shown to the list of
            authorized redirect URIs.
          </p>
          <div className="copy-row">
            <code>{googleCallbackUrl(publicBaseUrl)}</code>
            <CopyButton value={googleCallbackUrl(publicBaseUrl)} label="Copy callback URL" />
          </div>
        </details>
      </div>
    );
  }
  if (adapter.id === 'notion') {
    return (
      <>
        {connected(adapter) && (
          <p>To remove the connection in Notion, open Notion Settings &gt; Connections.</p>
        )}
        <p>Signing in with Notion again reconnects Notion.</p>
      </>
    );
  }
  if (!connected(adapter)) return null;
  if (adapter.id === 'gdrive') {
    return (
      <div>
        <p>
          Disconnecting, or reconnecting with a different Google account, deletes all Google Drive
          scopes and pending Google Drive approval requests for this user. Reconnecting with the
          same Google account keeps its scopes.
        </p>
        <p>
          ScopeMCP tries to revoke the Google token when you disconnect. Check and remove any
          remaining ScopeMCP access in Google Account &gt; Security &gt; Third-party apps &amp;
          services.
        </p>
      </div>
    );
  }
  return null;
}

function disconnectWarning(adapter: AdapterStatus) {
  return adapter.id === 'gdrive'
    ? 'Disconnect Google Drive? This deletes all Google Drive scopes and pending Google Drive approval requests.'
    : `Disconnect ${adapter.displayName}? Its scopes are paused until you reconnect.`;
}

export function DashboardPage() {
  const [session, setSession] = useState<Session>();
  const [status, setStatus] = useState<Status>();
  const [health, setHealth] = useState('Checking');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [onboardingRevision, setOnboardingRevision] = useState(0);

  useEffect(() => {
    async function load() {
      const response = await api<Session>('/api/session');
      if (response.status === 401) {
        const setup = await api<{ required: boolean }>('/api/setup');
        if (setup.status !== 200) throw new Error();
        window.location.replace(setup.data.required ? '/ui/setup' : '/ui/login?next=/ui/');
        return;
      }
      if (response.status !== 200) throw new Error();
      setSession(response.data);
      const [healthResponse, statusResponse] = await Promise.all([
        fetch('/healthz').catch(() => null),
        api<Status>('/api/status'),
      ]);
      setHealth(healthResponse?.ok ? 'OK' : 'Unreachable');
      if (statusResponse.status !== 200) throw new Error();
      setStatus(statusResponse.data);
    }
    load().catch(() => setError('Cannot load gateway information.'));
  }, []);

  async function updateConnection(adapter: AdapterStatus, action: 'connect' | 'disconnect') {
    // An unconfigured service is never contacted.
    if (!session || !adapter.configured) return;
    if (action === 'disconnect' && !window.confirm(disconnectWarning(adapter))) return;
    const adapterId = adapter.id;
    setBusy(true);
    setError('');
    const url = new URL(window.location.href);
    url.searchParams.delete('connected');
    url.searchParams.delete('connect_error');
    url.searchParams.delete('reason');
    window.history.replaceState(null, '', url);
    try {
      const response = await api<{ authorizationUrl: string }>(
        `/api/adapters/${encodeURIComponent(adapterId)}/${action}`,
        { method: 'POST', csrfToken: session.csrfToken },
      );
      if (response.status !== 200) throw new Error();
      if (action === 'connect') {
        window.location.assign(response.data.authorizationUrl);
      } else {
        const updated = await api<Status>('/api/status');
        if (updated.status !== 200) throw new Error();
        setStatus(updated.data);
        if (adapterId === 'notion') setOnboardingRevision((revision) => revision + 1);
      }
    } catch {
      setError(action === 'connect' ? 'Could not connect. Try again.' : 'Could not disconnect.');
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (!session) return;
    setBusy(true);
    setError('');
    try {
      const { status } = await api('/api/logout', { method: 'POST', csrfToken: session.csrfToken });
      if (status === 200 || status === 401) window.location.assign('/ui/login');
      else setError('Could not sign out.');
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  const query = new URLSearchParams(window.location.search);
  return (
    <main>
      <div className="page-header">
        <h1>Dashboard</h1>
        {session && (
          <div className="actions">
            <span
              className={`badge ${health === 'OK' ? 'success' : health === 'Checking' ? '' : 'danger'}`}
            >
              Gateway status: {health}
            </span>
            <span className="muted">{session.user.label}</span>
            <button className="small" type="button" disabled={busy} onClick={logout}>
              Sign out
            </button>
          </div>
        )}
      </div>
      {query.has('connected') && (
        <p role="status" className="success">
          Connected.
        </p>
      )}
      {query.has('connect_error') && (
        <p role="alert">
          {query.get('reason') === 'different_account'
            ? 'Reconnect Notion with the same Notion account you sign in with.'
            : 'Could not connect. Try again.'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {!session && !error && (
        <p role="status" className="loading">
          Checking
        </p>
      )}
      {session && (
        <Onboarding
          key={onboardingRevision}
          csrfToken={session.csrfToken}
          checklist="link"
          collapsible
        />
      )}
      {status && (
        <>
          <section>
            <h2>MCP connection URL</h2>
            <p>Enter this URL as a custom connector in Claude or ChatGPT.</p>
            <div className="copy-row">
              <code>{status.mcpUrl}</code>
              <CopyButton value={status.mcpUrl} label="Copy MCP URL" />
            </div>
            <p className="muted">
              For clients that do not send conversation information, create a Profile URL or a
              signed session code on the <a href="/ui/sessions">Conversation scopes</a> page.
            </p>
          </section>
          <section>
            <h2>Service connections</h2>
            <ul className="services">
              {status.adapters.map((adapter) => (
                <li className="service" key={adapter.id}>
                  <div className="service-header">
                    <div>
                      <strong>{adapter.displayName}</strong>
                      <Separator />
                      <span className={`badge ${adapterStatusTones[adapter.status] ?? ''}`}>
                        {adapterStatusLabels[adapter.status] ?? adapter.status}
                      </span>
                    </div>
                    <div className="actions">
                      <button
                        type="button"
                        className={
                          adapter.configured && adapter.status !== 'active' ? 'primary' : undefined
                        }
                        disabled={busy || !adapter.configured}
                        onClick={() => updateConnection(adapter, 'connect')}
                      >
                        {connected(adapter) ? 'Reconnect' : 'Connect'}
                      </button>
                      {connected(adapter) && (
                        <button
                          className="danger"
                          type="button"
                          disabled={busy}
                          onClick={() => updateConnection(adapter, 'disconnect')}
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  </div>
                  <AdapterNotice adapter={adapter} publicBaseUrl={status.publicBaseUrl} />
                </li>
              ))}
            </ul>
          </section>
          <OnboardingChecklist />
        </>
      )}
    </main>
  );
}
