import { type FormEvent, useEffect, useState } from 'react';
import { api } from '../api.js';

export function SetupPage() {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ required: boolean }>('/api/setup')
      .then(({ status, data }) => {
        if (status !== 200) throw new Error();
        if (data.required) setReady(true);
        else window.location.replace('/ui/login');
      })
      .catch(() => setError('Cannot check setup status.'));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { status } = await api('/api/setup', {
        method: 'POST',
        body: { email: fields.get('email'), password: fields.get('password') },
      });
      if (status === 201) window.location.assign('/ui/');
      else if (status === 409) window.location.assign('/ui/login');
      else setError('Cannot create the admin account. Check what you entered.');
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Create admin account</h1>
      {error && <p role="alert">{error}</p>}
      {ready && (
        <form onSubmit={submit}>
          <p>
            <label>
              Email{' '}
              <input name="email" type="email" autoComplete="username" maxLength={254} required />
            </label>
          </p>
          <p>
            <label>
              Password (at least 12 characters){' '}
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                maxLength={1024}
                required
              />
            </label>
          </p>
          <button type="submit" disabled={busy}>
            Create account
          </button>
        </form>
      )}
    </main>
  );
}
