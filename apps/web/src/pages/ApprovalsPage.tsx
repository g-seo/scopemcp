import { useEffect, useState } from 'react';
import { api, loadSession } from '../api.js';

type Approval = {
  id: string;
  adapterId: string;
  selector: { resourceId: string; resourceType: string; includeDescendants: boolean };
  reason: string;
  session: { id: string; label: string };
};

type ApprovalDetail = Approval & {
  status: 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED';
  csrfNonce?: string;
};

const statusLabels = {
  PENDING: '승인 대기 중',
  APPROVED: '승인했습니다.',
  DENIED: '거부했습니다.',
  EXPIRED: '요청이 만료되었습니다.',
};

const errors: Record<number, string> = {
  403: '이 요청을 처리할 권한이 없습니다. 페이지를 새로고침해 주세요.',
  404: '승인 요청을 찾을 수 없습니다.',
  409: '이미 처리되었거나 대화가 비활성 상태입니다.',
  410: '요청이 만료되었습니다.',
};
const RESOURCE_UNVERIFIED =
  'Google Drive에서 대상 항목을 확인할 수 없어 승인하지 못했습니다. 휴지통에 있거나 바로가기이거나 접근할 수 없는 항목일 수 있습니다. 요청은 아직 대기 중입니다.';

export function ApprovalsPage({ id }: { id?: string }) {
  const [csrfToken, setCsrfToken] = useState('');
  const [approvals, setApprovals] = useState<Approval[]>();
  const [approval, setApproval] = useState<ApprovalDetail>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = id ? `/api/approvals/${encodeURIComponent(id)}` : '/api/approvals';

  useEffect(() => {
    async function load() {
      const session = await loadSession();
      if (!session) return;
      setCsrfToken(session.csrfToken);
      if (id) {
        const { status, data } = await api<ApprovalDetail>(path);
        if (status === 200) setApproval(data);
        else setError(errors[status] ?? '승인 요청을 불러올 수 없습니다.');
      } else {
        const { status, data } = await api<{ approvals: Approval[] }>(path);
        if (status === 200) setApprovals(data.approvals);
        else setError('승인 요청을 불러올 수 없습니다.');
      }
    }
    load().catch(() => setError('서버에 연결할 수 없습니다.'));
  }, [id, path]);

  async function decide(action: 'approve' | 'deny') {
    if (!approval?.csrfNonce) return;
    setBusy(true);
    setError('');
    try {
      const { status, data } = await api<{ status?: ApprovalDetail['status']; error?: string }>(
        `${path}/${action}`,
        {
          method: 'POST',
          csrfToken,
          body: { csrfNonce: approval.csrfNonce },
        },
      );
      if (status === 200 && data.status)
        setApproval({ ...approval, status: data.status, csrfNonce: undefined });
      else {
        setError(
          status === 409 && data?.error === 'resource_unverified'
            ? RESOURCE_UNVERIFIED
            : (errors[status] ?? '승인 요청을 처리할 수 없습니다.'),
        );
        if (status === 410) setApproval({ ...approval, status: 'EXPIRED', csrfNonce: undefined });
      }
    } catch {
      setError('서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <p>
        <a href={id ? '/ui/approvals' : '/ui/'}>{id ? '승인 요청 목록' : '대시보드'}</a>
      </p>
      <h1>범위 확장 승인 요청</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !approval && !approvals && <p role="status">불러오는 중</p>}
      {approvals &&
        (approvals.length ? (
          <ul>
            {approvals.map((item) => (
              <li key={item.id}>
                <a href={`/ui/approvals/${item.id}`}>
                  {item.session.label} · {item.selector.resourceId}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p>대기 중인 승인 요청이 없습니다.</p>
        ))}
      {approval && (
        <>
          <dl>
            <dt>대상 문서</dt>
            <dd>
              {approval.adapterId} · {approval.selector.resourceType} ·{' '}
              <code>{approval.selector.resourceId}</code>
            </dd>
            <dt>하위 문서 포함</dt>
            <dd>{approval.selector.includeDescendants ? '예' : '아니요'}</dd>
            <dt>요청 이유</dt>
            <dd>{approval.reason}</dd>
            <dt>대상 대화</dt>
            <dd>
              {approval.session.label} · <code>{approval.session.id}</code>
            </dd>
          </dl>
          <p role="status">
            {
              statusLabels[
                approval.status === 'PENDING' && !approval.csrfNonce ? 'EXPIRED' : approval.status
              ]
            }
          </p>
          {approval.csrfNonce && (
            <>
              <button type="button" disabled={busy} onClick={() => decide('approve')}>
                승인
              </button>{' '}
              <button type="button" disabled={busy} onClick={() => decide('deny')}>
                거부
              </button>
            </>
          )}
        </>
      )}
    </main>
  );
}
