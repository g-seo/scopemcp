import { useEffect, useState } from 'react';
import { api, type NotionAuthorization, type SetupStatus, signInNextPath } from '../api.js';

export function LoginPage() {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const next = signInNextPath();
  const setupPath = `/ui/setup?next=${encodeURIComponent(next)}`;

  useEffect(() => {
    api<SetupStatus>('/api/setup')
      .then(({ status, data }) => {
        if (status !== 200) throw new Error();
        if (data.required) window.location.replace(setupPath);
        else setReady(true);
      })
      .catch(() => setError('Cannot check setup status.'));
  }, [setupPath]);

  async function signIn() {
    setBusy(true);
    setError('');
    try {
      const { status, data } = await api<NotionAuthorization>('/api/sign-in', {
        method: 'POST',
        body: { next },
      });
      if (status === 200) window.location.assign(data.authorizationUrl);
      else if (status === 409) window.location.replace(setupPath);
      else if (status === 429) setError('Too many sign-in attempts. Try again later.');
      else setError('Could not start Notion sign-in. Try again.');
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page-card narrow">
      <h1>Sign in to ScopeMCP</h1>
      <p>Choose which Notion and Google Drive items each conversation can read.</p>
      {error && <p role="alert">{error}</p>}
      {!ready && !error && (
        <p role="status" className="loading">
          Checking
        </p>
      )}
      {ready && (
        <>
          <button className="primary wide" type="button" disabled={busy} onClick={signIn}>
            Sign in with Notion
          </button>
          <p className="muted">Signing in with Notion also connects Notion.</p>
        </>
      )}
    </main>
  );
}
