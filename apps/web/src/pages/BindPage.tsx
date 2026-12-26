import { useEffect, useState } from 'react';
import { type AdapterStatus, api, isAdapterAvailable, saveErrorMessage } from '../api.js';
import { ScopePicker, type ScopeRuleInput, type ScopeTree } from '../components/ScopePicker.js';

const NEW_LINK = '이 링크를 사용할 수 없습니다. Claude 또는 ChatGPT에서 새 설정 링크를 요청하세요.';

type BindInfo = { adapters: AdapterStatus[]; existingRules: ScopeRuleInput[] };
type Loaded = BindInfo & { ticket: string; csrfToken: string };

export function BindPage() {
  const ticket = new URLSearchParams(window.location.search).get('ticket') ?? '';
  const [loaded, setLoaded] = useState<Loaded>();
  const [state, setState] = useState<'loading' | 'ready' | 'invalid' | 'saved'>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    // A response for an earlier ticket never replaces the current one.
    let current = true;
    setLoaded(undefined);
    setState('loading');
    setError('');
    async function load() {
      const session = await api<{ csrfToken: string }>('/api/session');
      if (!current) return;
      if (session.status === 401) {
        const next = window.location.pathname + window.location.search;
        window.location.replace(`/ui/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if (session.status !== 200) throw new Error();
      const bind = await api<BindInfo>(`/api/bind?ticket=${encodeURIComponent(ticket)}`);
      if (!current) return;
      if (bind.status === 404 || bind.status === 410) {
        setState('invalid');
        return;
      }
      if (bind.status !== 200) throw new Error();
      setLoaded({
        ticket,
        csrfToken: session.data.csrfToken,
        adapters: bind.data.adapters,
        existingRules: bind.data.existingRules ?? [],
      });
      setState('ready');
    }
    load().catch(() => {
      if (current) setError('설정 정보를 불러올 수 없습니다. 페이지를 새로고침해 주세요.');
    });
    return () => {
      current = false;
    };
  }, [ticket]);

  async function browse(adapterId: string, url: string) {
    if (!loaded) return null;
    setError('');
    try {
      const response = await api<ScopeTree & { error?: string }>('/api/bind/browse', {
        method: 'POST',
        body: { ticket: loaded.ticket, adapterId, url },
        csrfToken: loaded.csrfToken,
      });
      if (response.status === 410 || response.data.error === 'invalid_ticket') {
        setState('invalid');
      } else if (response.status === 200) {
        return response.data;
      } else {
        setError(
          adapterId === 'gdrive'
            ? 'Google Drive 항목을 불러올 수 없습니다. 주소와 접근 권한을 확인하세요.'
            : 'Notion 문서를 불러올 수 없습니다. 주소와 접근 권한을 확인하세요.',
        );
      }
    } catch {
      setError('서버에 연결할 수 없습니다.');
    }
    return null;
  }

  async function save(rules: ScopeRuleInput[]) {
    if (!loaded) return;
    setError('');
    try {
      const { status, data } = await api<{ error?: string }>('/api/bind', {
        method: 'POST',
        body: { ticket: loaded.ticket, rules },
        csrfToken: loaded.csrfToken,
      });
      if (status === 200) setState('saved');
      else if (status === 404 || status === 410) setState('invalid');
      else setError(saveErrorMessage(data.error));
    } catch {
      setError('서버에 연결할 수 없습니다.');
    }
  }

  const anyAvailable = loaded?.adapters.some(isAdapterAvailable) ?? false;
  return (
    <main>
      <h1>이 대화에서 읽을 범위</h1>
      <p>Notion과 Google Drive 범위를 함께 고르고 한 번에 저장하세요.</p>
      {error && <p role="alert">{error}</p>}
      {state === 'loading' && !error && <p role="status">확인 중</p>}
      {state === 'invalid' && <p role="alert">{NEW_LINK}</p>}
      {state === 'saved' && (
        <p role="status">문서 범위를 저장했습니다. Claude 또는 ChatGPT 대화로 돌아가세요.</p>
      )}
      {state === 'ready' && loaded && (
        <>
          {!anyAvailable && (
            <p>
              <a href="/ui/">대시보드에서 Notion이나 Google Drive를 먼저 연결하세요.</a>
            </p>
          )}
          <ScopePicker
            key={loaded.ticket}
            adapters={loaded.adapters}
            initialRules={loaded.existingRules}
            browse={browse}
            onSave={save}
            saveLabel="범위 저장"
          />
        </>
      )}
    </main>
  );
}
