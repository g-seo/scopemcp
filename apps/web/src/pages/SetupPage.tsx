import { type FormEvent, useEffect, useState } from 'react';
import { api, type NotionAuthorization, type SetupStatus, signInNextPath } from '../api.js';

export function SetupPage() {
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const next = signInNextPath();
  const login = `/ui/login?next=${encodeURIComponent(next)}`;

  useEffect(() => {
    api<SetupStatus>('/api/setup')
      .then(({ status, data }) => {
        if (status !== 200) throw new Error();
        if (data.required) setSetup(data);
        else window.location.replace(login);
      })
      .catch(() => setError('Cannot check setup status.'));
  }, [login]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { status, data } = await api<NotionAuthorization>('/api/setup', {
        method: 'POST',
        body: { setupCode: fields.get('setupCode'), next },
      });
      if (status === 200) window.location.assign(data.authorizationUrl);
      else if (status === 403) setError('The setup code is incorrect.');
      else if (status === 409) window.location.replace(login);
      else if (status === 429) setError('Too many attempts. Try again later.');
      else if (status === 503) {
        setError('Setup is unavailable until the server operator sets the SETUP_CODE secret.');
      } else setError('Could not start Notion sign-in. Try again.');
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page-card narrow">
      <h1>Set up ScopeMCP</h1>
      {error && !setup && <p role="alert">{error}</p>}
      {!setup && !error && (
        <p role="status" className="loading">
          Checking
        </p>
      )}
      {setup?.setupCodeConfigured === false && (
        <p role="alert">
          Setup is unavailable until the server operator sets the SETUP_CODE secret. On Cloudflare,
          add it under Workers &amp; Pages &gt; scopemcp &gt; Settings &gt; Variables and Secrets,
          or run <code>npx wrangler secret put SETUP_CODE</code>.
        </p>
      )}
      {setup && setup.setupCodeConfigured !== false && (
        <form onSubmit={submit}>
          {setup.link && (
            <p>Sign in with Notion to link your existing account and keep your data.</p>
          )}
          <label className="field">
            Setup code
            <input
              name="setupCode"
              type="password"
              autoComplete="off"
              maxLength={512}
              required
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'setup-error setup-hint' : 'setup-hint'}
            />
          </label>
          {error && (
            <p role="alert" id="setup-error">
              {error}
            </p>
          )}
          <p className="muted" id="setup-hint">
            Get the setup code from your server operator or the server startup console.
          </p>
          <button className="primary wide" type="submit" disabled={busy}>
            Continue with Notion
          </button>
        </form>
      )}
    </main>
  );
}
