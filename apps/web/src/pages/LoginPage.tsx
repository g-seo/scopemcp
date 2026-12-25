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
      else if (status === 429) setError('로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.');
      else setError('이메일 또는 비밀번호를 확인해 주세요.');
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>ScopeMCP 로그인</h1>
      {error && <p role="alert">{error}</p>}
      <form onSubmit={submit}>
        <p>
          <label>
            이메일{' '}
            <input name="email" type="email" autoComplete="username" maxLength={254} required />
          </label>
        </p>
        <p>
          <label>
            비밀번호{' '}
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
          로그인
        </button>
      </form>
    </main>
  );
}
