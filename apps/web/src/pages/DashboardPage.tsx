import { useEffect, useState } from 'react';
import { type AdapterStatus, api, type GatewayStatus } from '../api.js';
import { OnboardingChecklist } from '../components/OnboardingChecklist.js';

type Session = { user: { email: string }; csrfToken: string };
type Status = GatewayStatus;

const adapterStatusLabels: Record<string, string> = {
  active: '연결됨',
  not_connected: '연결 안 됨',
  not_configured: '서버 설정 필요',
  reauth_required: '다시 로그인 필요',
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
      return <p>서버에서 이 서비스를 설정해야 연결할 수 있습니다.</p>;
    }
    return (
      <div>
        <p>
          Google Drive를 연결하려면 서버 운영자가 개인 Google Cloud OAuth 클라이언트를 만들고 서버
          환경 변수 <code>GOOGLE_CLIENT_ID</code>와 <code>GOOGLE_CLIENT_SECRET</code>을 함께 설정한
          뒤 서버를 다시 시작해야 합니다.
        </p>
        <p>
          OAuth 클라이언트의 승인된 리디렉션 URI에는 다음 주소를 그대로 등록하세요.{' '}
          <code>{googleCallbackUrl(publicBaseUrl)}</code>
        </p>
        <p>
          설정 전에는 Google Drive 범위가 멈춰 있고 ScopeMCP는 Google에 요청을 보내지 않습니다.
          Notion은 그대로 사용할 수 있습니다.
        </p>
      </div>
    );
  }
  if (!connected(adapter)) return null;
  if (adapter.id === 'notion') {
    return (
      <p>
        연결을 해제해도 Notion에는 연결이 남아 있습니다. Notion 설정 &gt; 연결에서 ScopeMCP를
        제거하세요.
      </p>
    );
  }
  if (adapter.id === 'gdrive') {
    return (
      <div>
        <p>
          연결을 해제하거나 다른 Google 계정으로 다시 연결하면 이 사용자의 모든 Google Drive 범위와
          대기 중인 Google Drive 승인 요청이 삭제됩니다. 같은 Google 계정으로 다시 연결하면 범위가
          유지됩니다.
        </p>
        <p>
          ScopeMCP는 연결을 해제할 때 Google 토큰 철회를 시도합니다. Google 계정 관리 &gt; 보안 &gt;
          타사 앱 및 서비스에서 남은 ScopeMCP 접근 권한을 확인하고 제거하세요.
        </p>
      </div>
    );
  }
  return null;
}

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

  async function updateConnection(adapter: AdapterStatus, action: 'connect' | 'disconnect') {
    // An unconfigured service is never contacted.
    if (!session || !adapter.configured) return;
    const adapterId = adapter.id;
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
                  disabled={busy || !adapter.configured}
                  onClick={() => updateConnection(adapter, 'connect')}
                >
                  {connected(adapter) ? '다시 연결' : '연결'}
                </button>
                {connected(adapter) && (
                  <>
                    {' '}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => updateConnection(adapter, 'disconnect')}
                    >
                      연결 해제
                    </button>
                  </>
                )}
                <AdapterNotice adapter={adapter} publicBaseUrl={status.publicBaseUrl} />
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
