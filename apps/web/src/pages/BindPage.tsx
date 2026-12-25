import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { ScopePicker, type ScopeRuleInput, type ScopeTree } from '../components/ScopePicker.js';

const NEW_LINK = '이 링크를 사용할 수 없습니다. Claude 또는 ChatGPT에서 새 설정 링크를 요청하세요.';

export function BindPage() {
  const ticket = new URLSearchParams(window.location.search).get('ticket') ?? '';
  const [csrfToken, setCsrfToken] = useState('');
  const [state, setState] = useState<'loading' | 'ready' | 'disconnected' | 'invalid' | 'saved'>(
    'loading',
  );
  const [error, setError] = useState('');

  useEffect(() => {
    async function load() {
      const session = await api<{ csrfToken: string }>('/api/session');
      if (session.status === 401) {
        const next = window.location.pathname + window.location.search;
        window.location.replace(`/ui/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if (session.status !== 200) throw new Error();
      const bind = await api<{ adapters: { id: string; status: string }[] }>(
        `/api/bind?ticket=${encodeURIComponent(ticket)}`,
      );
      if (bind.status === 404 || bind.status === 410) {
        setState('invalid');
        return;
      }
      if (bind.status !== 200) throw new Error();
      setCsrfToken(session.data.csrfToken);
      const connected = bind.data.adapters.some(
        ({ id, status }) => id === 'notion' && status === 'active',
      );
      setState(connected ? 'ready' : 'disconnected');
    }
    load().catch(() => setError('설정 정보를 불러올 수 없습니다. 페이지를 새로고침해 주세요.'));
  }, [ticket]);

  async function browse(url: string) {
    setError('');
    try {
      const response = await api<ScopeTree & { error?: string }>('/api/bind/browse', {
        method: 'POST',
        body: { ticket, adapterId: 'notion', url },
        csrfToken,
      });
      if (response.status === 410 || response.data.error === 'invalid_ticket') {
        setState('invalid');
      } else if (response.status === 200) {
        return response.data;
      } else {
        setError('Notion 문서를 불러올 수 없습니다. 주소와 접근 권한을 확인하세요.');
      }
    } catch {
      setError('서버에 연결할 수 없습니다.');
    }
    return null;
  }

  async function save(rules: ScopeRuleInput[]) {
    setError('');
    try {
      const { status } = await api('/api/bind', {
        method: 'POST',
        body: { ticket, adapterId: 'notion', rules },
        csrfToken,
      });
      if (status === 200) setState('saved');
      else if (status === 404 || status === 410) setState('invalid');
      else setError('저장할 수 없습니다. 다시 시도하세요.');
    } catch {
      setError('서버에 연결할 수 없습니다.');
    }
  }

  return (
    <main>
      <h1>이 대화에서 읽을 Notion 문서</h1>
      {error && <p role="alert">{error}</p>}
      {state === 'loading' && !error && <p role="status">확인 중</p>}
      {state === 'invalid' && <p role="alert">{NEW_LINK}</p>}
      {state === 'disconnected' && (
        <p>
          <a href="/ui/">대시보드에서 Notion을 먼저 연결하세요.</a>
        </p>
      )}
      {state === 'saved' && (
        <p role="status">문서 범위를 저장했습니다. Claude 또는 ChatGPT 대화로 돌아가세요.</p>
      )}
      {state === 'ready' && <ScopePicker browse={browse} onSave={save} saveLabel="범위 저장" />}
    </main>
  );
}
