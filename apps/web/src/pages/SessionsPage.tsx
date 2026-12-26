import { useEffect, useState } from 'react';
import { api, loadSession } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { ScopePicker, type ScopeRuleInput, type ScopeTree } from '../components/ScopePicker.js';

const BINDING_LABELS = {
  anthropic_session: 'Claude 대화',
  openai_session: 'ChatGPT 대화',
  profile_url: '프로파일 URL',
  signed_token: '서명 세션 코드',
};
const PROFILE_HINT =
  '프로파일 URL 주소는 /mcp/p/<슬러그> 형식입니다. RFC 8707 resource 매개변수를 지원하는 OAuth 클라이언트만 연결할 수 있습니다.';
const SIGNED_HINT =
  'MCP 도구를 부를 때 이 코드를 session_token 인자로 보내세요. 코드는 비밀번호처럼 보관하세요.';
const SLUG_PATTERN = String.raw`[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?`;
const INVALID_SLUG =
  '슬러그는 영문 소문자, 숫자, 하이픈만 쓸 수 있습니다. 처음과 끝에는 영문 소문자 또는 숫자를 쓰세요.';
const SAVE_ERROR = '저장할 수 없습니다. 다시 시도하세요.';

type Rule = ScopeRuleInput & { id: string; adapterId: string };
type Session = {
  id: string;
  label: string;
  bindingKind: keyof typeof BINDING_LABELS;
  status: string;
  profileUrl?: string;
  clientBound?: boolean;
  rules: Rule[];
};

async function listSessions() {
  const response = await api<{ sessions: Session[] }>('/api/sessions');
  if (response.status !== 200) throw new Error('Sessions unavailable');
  return response.data.sessions;
}

function sessionPath(session: Session) {
  return `/api/sessions/${encodeURIComponent(session.id)}`;
}

export function SessionsPage() {
  const [sessions, setSessions] = useState<Session[]>();
  const [csrfToken, setCsrfToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [slug, setSlug] = useState('');
  const [profileLabel, setProfileLabel] = useState('');
  const [signedLabel, setSignedLabel] = useState('');
  const [createdUrl, setCreatedUrl] = useState('');
  const [createdCode, setCreatedCode] = useState<{ id: string; token: string }>();
  const [codes, setCodes] = useState(new Map<string, string>());
  const [editing, setEditing] = useState('');

  useEffect(() => {
    async function load() {
      const session = await loadSession();
      if (!session) return;
      setCsrfToken(session.csrfToken);
      setSessions(await listSessions());
    }
    load().catch(() => setError('대화별 범위를 불러올 수 없습니다.'));
  }, []);

  async function reload() {
    setSessions(await listSessions());
  }

  async function run<T>(
    action: () => Promise<T>,
    failure = '처리할 수 없습니다. 페이지를 새로고침해 주세요.',
  ) {
    setBusy(true);
    setError('');
    try {
      return await action();
    } catch {
      setError(failure);
      return null;
    } finally {
      setBusy(false);
    }
  }

  function browse(url: string) {
    return run(async () => {
      const response = await api<ScopeTree>('/api/sessions/browse', {
        method: 'POST',
        body: { adapterId: 'notion', url },
        csrfToken,
      });
      if (response.status !== 200) throw new Error();
      return response.data;
    }, 'Notion 문서를 불러올 수 없습니다. 주소와 접근 권한을 확인하세요.');
  }

  async function createProfile(rules: ScopeRuleInput[]) {
    if (!new RegExp(`^${SLUG_PATTERN}$`).test(slug)) {
      setError(INVALID_SLUG);
      return;
    }
    await run(async () => {
      const label = profileLabel.trim();
      const { status, data } = await api<{ mcpUrl: string; error?: string }>('/api/profiles', {
        method: 'POST',
        body: { slug, ...(label && { label }), adapterId: 'notion', rules },
        csrfToken,
      });
      if (status === 409) {
        setError(
          '이미 사용 중인 슬러그입니다. 철회된 프로파일이라면 아래 목록에서 범위 편집으로 다시 활성화하세요.',
        );
        return;
      }
      if (status === 400 && data.error === 'invalid_slug') {
        setError(INVALID_SLUG);
        return;
      }
      if (status !== 201) throw new Error();
      setCreatedUrl(data.mcpUrl);
      setSlug('');
      setProfileLabel('');
      await reload();
    }, SAVE_ERROR);
  }

  async function createSigned(rules: ScopeRuleInput[]) {
    await run(async () => {
      const label = signedLabel.trim();
      const { status, data } = await api<{ id: string; sessionToken: string }>(
        '/api/signed-sessions',
        {
          method: 'POST',
          body: { ...(label && { label }), adapterId: 'notion', rules },
          csrfToken,
        },
      );
      if (status !== 201) throw new Error();
      setCreatedCode({ id: data.id, token: data.sessionToken });
      setSignedLabel('');
      await reload();
    }, SAVE_ERROR);
  }

  async function mutate(path: string, body?: object, onSuccess?: () => void) {
    await run(async () => {
      const { status } = await api(path, { method: 'POST', body, csrfToken });
      if (status !== 200) throw new Error();
      onSuccess?.();
      await reload();
    });
  }

  function revoke(session: Session, rule?: Rule) {
    if (!window.confirm(rule ? '이 규칙을 철회할까요?' : '이 세션의 모든 범위를 철회할까요?'))
      return;
    const base = sessionPath(session);
    if (rule) return mutate(`${base}/rules/${encodeURIComponent(rule.id)}/revoke`);
    return mutate(`${base}/revoke`, undefined, () => {
      if (editing === session.id) setEditing('');
      if (createdCode?.id === session.id) setCreatedCode(undefined);
      setCodes((current) => {
        const next = new Map(current);
        next.delete(session.id);
        return next;
      });
    });
  }

  function resetClient(session: Session) {
    if (
      window.confirm(
        '연결된 OAuth 클라이언트를 해제할까요? 다음에 이 세션 코드를 쓰는 클라이언트가 세션을 차지합니다.',
      )
    ) {
      return mutate(`${sessionPath(session)}/reset-client`);
    }
  }

  function showCode(session: Session) {
    return run(async () => {
      const { status, data } = await api<{ sessionToken: string }>(
        `${sessionPath(session)}/token`,
        { csrfToken },
      );
      if (status !== 200) throw new Error();
      setCodes((current) => new Map(current).set(session.id, data.sessionToken));
    });
  }

  return (
    <main>
      <p>
        <a href="/ui/">대시보드</a>
      </p>
      <h1>대화별 범위</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !sessions && <p role="status">불러오는 중</p>}
      {sessions && (
        <>
          <section>
            <h2>프로파일 URL 만들기</h2>
            <p>{PROFILE_HINT}</p>
            <label>
              슬러그{' '}
              <input
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                maxLength={64}
                disabled={busy}
              />
            </label>{' '}
            <label>
              이름{' '}
              <input
                value={profileLabel}
                onChange={(event) => setProfileLabel(event.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>
            <ScopePicker
              key={createdUrl}
              browse={browse}
              onSave={createProfile}
              saveLabel="프로파일 URL 만들기"
              disabled={busy}
            />
            {createdUrl && (
              <p>
                <code>{createdUrl}</code>{' '}
                <CopyButton key={createdUrl} value={createdUrl} label="URL 복사" />
              </p>
            )}
          </section>
          <section>
            <h2>서명 세션 만들기</h2>
            <label>
              이름{' '}
              <input
                value={signedLabel}
                onChange={(event) => setSignedLabel(event.target.value)}
                maxLength={200}
                disabled={busy}
              />
            </label>
            <ScopePicker
              key={createdCode?.id ?? ''}
              browse={browse}
              onSave={createSigned}
              saveLabel="서명 세션 만들기"
              disabled={busy}
            />
            {createdCode && <SignedCode token={createdCode.token} />}
          </section>
        </>
      )}
      {sessions?.length === 0 && <p>설정된 세션이 없습니다.</p>}
      {sessions?.map((session) => {
        const { bindingKind, profileUrl } = session;
        const active = session.status === 'active';
        const code = codes.get(session.id);
        return (
          <section key={session.id}>
            <h2>{session.label}</h2>
            <p>
              {BINDING_LABELS[bindingKind] ?? bindingKind} · {active ? '활성' : '철회됨'}
            </p>
            {bindingKind === 'profile_url' && profileUrl && (
              <p>
                <code>{profileUrl}</code> <CopyButton value={profileUrl} label="URL 복사" />
              </p>
            )}
            {bindingKind === 'profile_url' && session.status === 'revoked' && (
              <p>
                {
                  '철회된 프로파일입니다. 같은 슬러그는 새로 만들 수 없으며, 범위 편집에서 문서를 다시 저장하면 활성화됩니다.'
                }
              </p>
            )}
            {bindingKind === 'signed_token' && (
              <>
                <p>
                  {session.clientBound
                    ? 'OAuth 클라이언트에 연결됨'
                    : '연결된 OAuth 클라이언트 없음'}
                </p>
                {active && (
                  <button type="button" disabled={busy} onClick={() => showCode(session)}>
                    세션 코드 보기
                  </button>
                )}
                {code && <SignedCode token={code} />}
                {session.clientBound && (
                  <button type="button" disabled={busy} onClick={() => resetClient(session)}>
                    클라이언트 연결 초기화
                  </button>
                )}
              </>
            )}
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
                  <button
                    type="button"
                    disabled={busy || editing === session.id}
                    onClick={() => revoke(session, rule)}
                  >
                    이 규칙 철회
                  </button>
                </li>
              ))}
            </ul>
            {(bindingKind === 'profile_url' || bindingKind === 'signed_token') && (
              <button
                type="button"
                disabled={busy}
                aria-expanded={editing === session.id}
                onClick={() => setEditing(editing === session.id ? '' : session.id)}
              >
                {editing === session.id ? '범위 편집 닫기' : '범위 편집'}
              </button>
            )}{' '}
            {active && (
              <button type="button" disabled={busy} onClick={() => revoke(session)}>
                세션 전체 철회
              </button>
            )}
            {editing === session.id && (
              <>
                {!active && <p>범위를 저장하면 세션이 다시 활성화됩니다.</p>}
                <ScopePicker
                  browse={browse}
                  initialRules={session.rules}
                  onSave={(rules) =>
                    mutate(`${sessionPath(session)}/rules`, { adapterId: 'notion', rules }, () =>
                      setEditing(''),
                    )
                  }
                  saveLabel="범위 저장"
                  disabled={busy}
                />
              </>
            )}
          </section>
        );
      })}
    </main>
  );
}

function SignedCode({ token }: { token: string }) {
  return (
    <>
      <p>{SIGNED_HINT}</p>
      <p>
        <code>{token}</code> <CopyButton key={token} value={token} label="세션 코드 복사" />
      </p>
    </>
  );
}
