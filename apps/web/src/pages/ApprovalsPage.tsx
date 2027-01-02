import { useEffect, useState } from 'react';
import { type AllowedSummary, api, loadSession, serviceName } from '../api.js';
import { AllowedItems } from '../components/AllowedItems.js';
import { typeLabel } from '../components/ResourceLabel.js';
import { descendantsLabel } from '../components/ScopePicker.js';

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
  APPROVED: 'Approved. Return to your conversation.',
  DENIED: 'Denied.',
  EXPIRED: 'The request expired.',
};
const statusTones = {
  PENDING: 'warning',
  APPROVED: 'success',
  DENIED: 'danger',
  EXPIRED: 'neutral',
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

  const status =
    approval?.status === 'PENDING' && !approval.csrfNonce ? 'EXPIRED' : approval?.status;
  return (
    <main className={id ? 'page-card' : undefined}>
      {id && (
        <p>
          <a href="/ui/approvals">Approval requests</a>
        </p>
      )}
      <h1>{id ? 'Scope expansion request' : 'Approval requests'}</h1>
      {!id && <p className="muted">Clients ask here to read items outside their current scope.</p>}
      {error && <p role="alert">{error}</p>}
      {!error && !approval && !approvals && (
        <p role="status" className="loading">
          Loading
        </p>
      )}
      {approvals &&
        (approvals.length ? (
          <ul className="rows links">
            {approvals.map((item) => (
              <li key={item.id}>
                <a href={`/ui/approvals/${item.id}`}>{item.session.label}</a>
                <div className="resource-meta">
                  <span className="badge">{serviceName(item.adapterId)}</span>{' '}
                  {typeLabel(item.selector.resourceType)} · <code>{item.selector.resourceId}</code>
                  {item.selector.includeDescendants && ` · ${descendantsLabel(item.adapterId)}`}
                </div>
                <blockquote>{item.reason}</blockquote>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">No pending approval requests.</p>
        ))}
      {approval && status && (
        <>
          <p role="status" className={statusTones[status]}>
            {statusLabels[status]}
          </p>
          {approval.status === 'APPROVED' && approval.allowed && (
            <AllowedItems allowed={approval.allowed} />
          )}
          <dl>
            <dt>Requested item</dt>
            <dd>
              {serviceName(approval.adapterId)} · {typeLabel(approval.selector.resourceType)}
              <br />
              <code>{approval.selector.resourceId}</code>
            </dd>
            <dt>{descendantsLabel(approval.adapterId)}</dt>
            <dd>
              {approval.selector.includeDescendants
                ? 'Yes. The client can also read everything below this item.'
                : 'No'}
            </dd>
            <dt>Reason given by the client</dt>
            <dd>
              <blockquote>{approval.reason}</blockquote>
            </dd>
            <dt>Conversation</dt>
            <dd>
              {approval.session.label}
              <br />
              <code>{approval.session.id}</code>
            </dd>
          </dl>
          {approval.csrfNonce && (
            <div className="actions">
              <button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => decide('approve')}
              >
                Approve
              </button>
              <button type="button" disabled={busy} onClick={() => decide('deny')}>
                Deny
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
