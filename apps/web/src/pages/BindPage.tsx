import { type FormEvent, useEffect, useState } from 'react';
import { api } from '../api.js';

type Node = { resourceId: string; resourceType: string; title: string; hasChildren: boolean };
type Tree = { root: Node; children: Node[] };
type Selection = { node: Node; includeDescendants: boolean };

const NEW_LINK = '이 링크를 사용할 수 없습니다. Claude에서 새 설정 링크를 요청하세요.';

export function BindPage() {
  const ticket = new URLSearchParams(window.location.search).get('ticket') ?? '';
  const [csrfToken, setCsrfToken] = useState('');
  const [state, setState] = useState<'loading' | 'ready' | 'disconnected' | 'invalid' | 'saved'>(
    'loading',
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [trees, setTrees] = useState<Tree[]>([]);
  const [selected, setSelected] = useState(new Map<string, Selection>());
  const tree = trees.at(-1);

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

  async function browse(url: string, drillDown: boolean) {
    setBusy(true);
    setError('');
    try {
      const response = await api<Tree & { error?: string }>('/api/bind/browse', {
        method: 'POST',
        body: { ticket, adapterId: 'notion', url },
        csrfToken,
      });
      if (response.status === 410 || response.data.error === 'invalid_ticket') {
        setState('invalid');
      } else if (response.status === 200) {
        setTrees((current) => (drillDown ? [...current, response.data] : [response.data]));
      } else {
        setError('Notion 문서를 불러올 수 없습니다. 주소와 접근 권한을 확인하세요.');
      }
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  function submitBrowse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = new FormData(event.currentTarget).get('url');
    if (typeof url === 'string') void browse(url, false);
  }

  function updateSelection(node: Node, selection: Selection | undefined) {
    setSelected((current) => {
      const next = new Map(current);
      if (selection) next.set(node.resourceId, selection);
      else next.delete(node.resourceId);
      return next;
    });
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      const rules = Array.from(selected.values(), ({ node, includeDescendants }) => ({
        selector: {
          resourceId: node.resourceId,
          resourceType: node.resourceType,
          includeDescendants,
        },
        displayLabel: node.title || node.resourceId,
      }));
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
    } finally {
      setBusy(false);
    }
  }

  function renderNode(node: Node, canBrowse: boolean) {
    const selection = selected.get(node.resourceId);
    return (
      <li key={node.resourceId}>
        <label>
          <input
            type="checkbox"
            checked={Boolean(selection)}
            disabled={!selection && selected.size >= 100}
            onChange={(event) =>
              updateSelection(
                node,
                event.target.checked ? { node, includeDescendants: false } : undefined,
              )
            }
          />
          {node.title || node.resourceId}
        </label>{' '}
        <label>
          <input
            type="checkbox"
            disabled={!selection}
            checked={selection?.includeDescendants ?? false}
            onChange={(event) =>
              updateSelection(node, { node, includeDescendants: event.target.checked })
            }
          />
          하위 페이지 포함
        </label>{' '}
        {canBrowse && node.hasChildren && (
          <button type="button" onClick={() => browse(node.resourceId, true)}>
            하위 페이지 보기
          </button>
        )}
      </li>
    );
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
        <p role="status">문서 범위를 저장했습니다. Claude 대화로 돌아가세요.</p>
      )}
      {state === 'ready' && (
        <>
          <form onSubmit={submitBrowse}>
            <label>
              Notion 주소 또는 ID <input name="url" required disabled={busy} />
            </label>{' '}
            <button type="submit" disabled={busy}>
              문서 찾기
            </button>
          </form>
          {tree && (
            <fieldset disabled={busy}>
              <legend>읽을 문서 선택</legend>
              {trees.length > 1 && (
                <button type="button" onClick={() => setTrees((current) => current.slice(0, -1))}>
                  상위 페이지로
                </button>
              )}
              <ul>{renderNode(tree.root, false)}</ul>
              {tree.children.length > 0 && (
                <ul>{tree.children.map((child) => renderNode(child, true))}</ul>
              )}
            </fieldset>
          )}
          {selected.size > 0 && (
            <fieldset disabled={busy}>
              <legend>선택한 문서 ({selected.size}/100)</legend>
              <ul>{[...selected.values()].map(({ node }) => renderNode(node, false))}</ul>
              <button type="button" onClick={save}>
                범위 저장
              </button>
            </fieldset>
          )}
        </>
      )}
    </main>
  );
}
