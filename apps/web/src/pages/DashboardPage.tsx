import { useEffect, useState } from 'react';
import { api } from '../api.js';

type Session = { user: { email: string }; csrfToken: string };
type Status = { mcpUrl: string; adapters: { id: string; displayName: string; status: string }[] };

const adapterStatusLabels: Record<string, string> = {
  active: '연결됨',
  not_connected: '연결 안 됨',
  reauth_required: '다시 로그인 필요',
};

export function DashboardPage() {
  const [session, setSession] = useState<Session>();
  const [status, setStatus] = useState<Status>();
  const [health, setHealth] = useState('확인 중');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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
      setHealth(healthResponse?.ok ? '정상' : '연결할 수 없음');
      if (statusResponse.status !== 200) throw new Error();
      setStatus(statusResponse.data);
    }
    load().catch(() => setError('게이트웨이 정보를 불러올 수 없습니다.'));
  }, []);

  async function logout() {
    if (!session) return;
    setBusy(true);
    setError('');
    try {
      const { status } = await api('/api/logout', { method: 'POST', csrfToken: session.csrfToken });
      if (status === 200 || status === 401) window.location.assign('/ui/login');
      else setError('로그아웃할 수 없습니다.');
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>ScopeMCP</h1>
      {error && <p role="alert">{error}</p>}
      {!session && !error && <p role="status">확인 중</p>}
      {session && (
        <>
          <p>
            {session.user.email}{' '}
            <button type="button" disabled={busy} onClick={logout}>
              로그아웃
            </button>
          </p>
          <p>게이트웨이 상태 {health}</p>
        </>
      )}
      {status && (
        <>
          <h2>MCP 연결 주소</h2>
          <p>
            <code>{status.mcpUrl}</code>
          </p>
          <p>Claude의 사용자 지정 커넥터에 이 주소를 입력하세요.</p>
          <h2>서비스 연결</h2>
          <ul>
            {status.adapters.map((adapter) => (
              <li key={adapter.id}>
                {adapter.displayName} · {adapterStatusLabels[adapter.status] ?? adapter.status}
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
