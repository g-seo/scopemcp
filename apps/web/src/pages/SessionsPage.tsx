import { useEffect, useState } from 'react';
import { api, loadSession } from '../api.js';

type Rule = {
  id: string;
  adapterId: string;
  displayLabel: string;
  selector: { resourceId: string; includeDescendants: boolean };
};
type Session = { id: string; label: string; status: string; rules: Rule[] };

async function listSessions() {
  const response = await api<{ sessions: Session[] }>('/api/sessions');
  if (response.status !== 200) throw new Error('Sessions unavailable');
  return response.data.sessions;
}

export function SessionsPage() {
  const [sessions, setSessions] = useState<Session[]>();
  const [csrfToken, setCsrfToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    async function load() {
      const session = await loadSession();
      if (!session) return;
      setCsrfToken(session.csrfToken);
      setSessions(await listSessions());
    }
    load().catch(() => setError('대화별 범위를 불러올 수 없습니다.'));
  }, []);

  async function revoke(session: Session, rule?: Rule) {
    if (!window.confirm(rule ? '이 규칙을 철회할까요?' : '이 대화의 모든 범위를 철회할까요?'))
      return;
    setBusy(true);
    setError('');
    try {
      const base = `/api/sessions/${encodeURIComponent(session.id)}`;
      const target = rule ? `${base}/rules/${encodeURIComponent(rule.id)}` : base;
      const { status } = await api(`${target}/revoke`, { method: 'POST', csrfToken });
      if (status !== 200) {
        setError('철회할 수 없습니다. 페이지를 새로고침해 주세요.');
        return;
      }
      setSessions(await listSessions());
    } catch {
      setError('최신 범위를 불러올 수 없습니다. 페이지를 새로고침해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <p>
        <a href="/ui/">대시보드</a>
      </p>
      <h1>대화별 범위</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !sessions && <p role="status">불러오는 중</p>}
      {sessions?.length === 0 && <p>설정된 대화가 없습니다.</p>}
      {sessions?.map((session) => (
        <section key={session.id}>
          <h2>{session.label}</h2>
          <p>
            <code>{session.id}</code> · {session.status === 'active' ? '활성' : '철회됨'}
          </p>
          {session.rules.length === 0 && <p>문서 범위가 없습니다.</p>}
          <ul>
            {session.rules.map((rule) => (
              <li key={rule.id}>
                {rule.adapterId} · {rule.displayLabel}
                {rule.displayLabel !== rule.selector.resourceId && (
                  <>
                    {' '}
                    · <code>{rule.selector.resourceId}</code>
                  </>
                )}
                {rule.selector.includeDescendants && ' · 하위 문서 포함'}{' '}
                <button type="button" disabled={busy} onClick={() => revoke(session, rule)}>
                  이 규칙 철회
                </button>
              </li>
            ))}
          </ul>
          {session.status === 'active' && (
            <button type="button" disabled={busy} onClick={() => revoke(session)}>
              대화 전체 철회
            </button>
          )}
        </section>
      ))}
    </main>
  );
}
