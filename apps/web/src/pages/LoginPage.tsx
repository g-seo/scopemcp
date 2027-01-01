import { type FormEvent, useState } from 'react';
import { api } from '../api.js';

function nextPath(): string {
  const next = new URLSearchParams(window.location.search).get('next');
  if (!next?.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) {
    return '/ui/';
  }
  const target = new URL(next, window.location.origin);
  return target.origin === window.location.origin ? target.href : '/ui/';
}

export function LoginPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { status } = await api('/api/login', {
        method: 'POST',
        body: { email: fields.get('email'), password: fields.get('password') },
      });
      if (status === 200) window.location.assign(nextPath());
      else if (status === 429) setError('Too many sign-in attempts. Try again later.');
      else setError('Check your email and password.');
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Sign in to ScopeMCP</h1>
      {error && <p role="alert">{error}</p>}
      <form onSubmit={submit}>
        <p>
          <label>
            Email{' '}
            <input name="email" type="email" autoComplete="username" maxLength={254} required />
          </label>
        </p>
        <p>
          <label>
            Password{' '}
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={1024}
              required
            />
          </label>
        </p>
        <button type="submit" disabled={busy}>
          Sign in
        </button>
      </form>
    </main>
  );
}
