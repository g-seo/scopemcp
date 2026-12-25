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
      .catch(() => setError('설정 상태를 확인할 수 없습니다.'));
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
      else setError('관리자 계정을 만들 수 없습니다. 입력한 내용을 확인해 주세요.');
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>관리자 계정 만들기</h1>
      {error && <p role="alert">{error}</p>}
      {ready && (
        <form onSubmit={submit}>
          <p>
            <label>
              이메일{' '}
              <input name="email" type="email" autoComplete="username" maxLength={254} required />
            </label>
          </p>
          <p>
            <label>
              비밀번호 (12자 이상){' '}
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
            계정 만들기
          </button>
        </form>
      )}
    </main>
  );
}
