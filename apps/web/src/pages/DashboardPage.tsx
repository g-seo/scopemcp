import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { OnboardingChecklist } from '../components/OnboardingChecklist.js';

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

  async function updateConnection(adapterId: string, action: 'connect' | 'disconnect') {
    if (!session) return;
    setBusy(true);
    setError('');
    const url = new URL(window.location.href);
    url.searchParams.delete('connected');
    url.searchParams.delete('connect_error');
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
      }
    } catch {
      setError(
        action === 'connect'
          ? '연결하지 못했습니다. 다시 시도하세요.'
          : '연결을 해제하지 못했습니다.',
      );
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
      else setError('로그아웃할 수 없습니다.');
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  const query = new URLSearchParams(window.location.search);
  return (
    <main>
      <h1>ScopeMCP</h1>
      {query.has('connected') && <p role="status">연결되었습니다.</p>}
      {query.has('connect_error') && <p role="alert">연결하지 못했습니다. 다시 시도하세요.</p>}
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
          <p>Claude 또는 ChatGPT의 사용자 지정 커넥터에 이 주소를 입력하세요.</p>
          <p>
            대화 정보를 보내지 않는 클라이언트는 대화별 범위 화면에서 프로파일 URL이나 서명 세션
            코드를 만드세요.
          </p>
          <OnboardingChecklist />
          <nav aria-label="범위 관리">
            <ul>
              <li>
                <a href="/ui/approvals">승인 요청</a>
              </li>
              <li>
                <a href="/ui/sessions">대화별 범위 · 프로파일 URL · 서명 세션</a>
              </li>
              <li>
                <a href="/ui/audit">감사 로그</a>
              </li>
            </ul>
          </nav>
          <h2>서비스 연결</h2>
          <ul>
            {status.adapters.map((adapter) => (
              <li key={adapter.id}>
                {adapter.displayName} · {adapterStatusLabels[adapter.status] ?? adapter.status}{' '}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => updateConnection(adapter.id, 'connect')}
                >
                  {adapter.status === 'not_connected' ? '연결' : '다시 연결'}
                </button>
                {adapter.status !== 'not_connected' && (
                  <>
                    {' '}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => updateConnection(adapter.id, 'disconnect')}
                    >
                      연결 해제
                    </button>
                    {adapter.id === 'notion' && (
                      <p>
                        연결을 해제해도 Notion에는 연결이 남아 있습니다. Notion 설정 &gt; 연결에서
                        ScopeMCP를 제거하세요.
                      </p>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
