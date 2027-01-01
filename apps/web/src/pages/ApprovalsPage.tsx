import { useEffect, useState } from 'react';
import { type AllowedSummary, api, loadSession } from '../api.js';
import { AllowedItems } from '../components/AllowedItems.js';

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
  allowed?: AllowedSummary;
};

const statusLabels = {
  PENDING: 'Pending approval',
  APPROVED: 'Approved.',
  DENIED: 'Denied.',
  EXPIRED: 'The request expired.',
};

const errors: Record<number, string> = {
  403: 'You do not have permission to handle this request. Refresh the page.',
  404: 'Approval request not found.',
  409: 'This request was already handled, or the conversation is inactive.',
  410: 'The request expired.',
};
const RESOURCE_UNVERIFIED =
  'The target item could not be verified in Google Drive, so the request was not approved. It may be in the trash, a shortcut, or inaccessible. The request is still pending.';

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
        else setError(errors[status] ?? 'Cannot load approval requests.');
      } else {
        const { status, data } = await api<{ approvals: Approval[] }>(path);
        if (status === 200) setApprovals(data.approvals);
        else setError('Cannot load approval requests.');
      }
    }
    load().catch(() => setError('Cannot reach the server.'));
  }, [id, path]);

  async function decide(action: 'approve' | 'deny') {
    if (!approval?.csrfNonce) return;
    setBusy(true);
    setError('');
    try {
      const { status, data } = await api<{
        status?: ApprovalDetail['status'];
        error?: string;
        allowed?: AllowedSummary;
      }>(`${path}/${action}`, {
        method: 'POST',
        csrfToken,
        body: { csrfNonce: approval.csrfNonce },
      });
      if (status === 200 && data.status)
        setApproval({
          ...approval,
          status: data.status,
          csrfNonce: undefined,
          allowed: data.allowed,
        });
      else {
        setError(
          status === 409 && data?.error === 'resource_unverified'
            ? RESOURCE_UNVERIFIED
            : (errors[status] ?? 'Cannot handle the approval request.'),
        );
        if (status === 410) setApproval({ ...approval, status: 'EXPIRED', csrfNonce: undefined });
      }
    } catch {
      setError('Cannot reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page-card">
      <p>
        <a href={id ? '/ui/approvals' : '/ui/'}>{id ? 'Approval requests' : 'Dashboard'}</a>
      </p>
      <h1>Scope expansion requests</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !approval && !approvals && <p role="status">Loading</p>}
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
          <p>No pending approval requests.</p>
        ))}
      {approval && (
        <>
          <dl>
            <dt>Target page</dt>
            <dd>
              {approval.adapterId} · {approval.selector.resourceType} ·{' '}
              <code>{approval.selector.resourceId}</code>
            </dd>
            <dt>Include subpages</dt>
            <dd>{approval.selector.includeDescendants ? 'Yes' : 'No'}</dd>
            <dt>Reason</dt>
            <dd>{approval.reason}</dd>
            <dt>Target conversation</dt>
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
          {approval.status === 'APPROVED' && approval.allowed && (
            <AllowedItems allowed={approval.allowed} />
          )}
          {approval.csrfNonce && (
            <>
              <button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => decide('approve')}
              >
                Approve
              </button>{' '}
              <button type="button" disabled={busy} onClick={() => decide('deny')}>
                Deny
              </button>
            </>
          )}
        </>
      )}
    </main>
  );
}
