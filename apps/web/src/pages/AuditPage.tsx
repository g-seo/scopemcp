import { type FormEvent, useEffect, useState } from 'react';
import { api, loadSession } from '../api.js';

type Entry = {
  id: number;
  ts: number;
  sessionId: string | null;
  adapterId: string;
  tool: string;
  action: string;
  targetId: string | null;
  decision: string;
  reasonCode: string;
};
const decisions = ['ALLOW', 'DENY', 'PENDING', 'APPROVED', 'REVOKED'];
const decisionTones: Record<string, string> = {
  ALLOW: 'success',
  DENY: 'danger',
  PENDING: 'warning',
  APPROVED: 'info',
};
/** Suggestions only. A newly registered adapter can still be typed in. */
const adapterIds = ['notion', 'gdrive', 'gateway'];

export function AuditPage() {
  const [entries, setEntries] = useState<Entry[]>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState(() => new URLSearchParams());
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let current = true;
    async function load() {
      const session = await loadSession();
      if (!session || !current) return;
      const { status, data } = await api<{ entries: Entry[] }>(`/api/audit?${filter}`);
      if (!current) return;
      if (status !== 200) throw new Error('Audit unavailable');
      setEntries(data.entries);
    }
    load()
      .catch(() => {
        if (current) setError('Cannot load the audit log.');
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [filter]);

  function applyFilter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const query = new URLSearchParams();
    for (const key of ['sessionId', 'decision', 'adapterId']) {
      const value = String(values.get(key) ?? '').trim();
      if (value) query.set(key, value);
    }
    setError('');
    setEntries(undefined);
    setBusy(true);
    setFilter(query);
  }

  return (
    <main>
      <h1>Audit log</h1>
      <p className="muted">Client requests and scope changes, with the decision for each.</p>
      <form className="filters" onSubmit={applyFilter}>
        <label className="field">
          Conversation ID
          <input name="sessionId" maxLength={128} />
        </label>
        <label className="field">
          Decision
          <select name="decision">
            <option value="">All</option>
            {decisions.map((decision) => (
              <option key={decision}>{decision}</option>
            ))}
          </select>
        </label>
        <label className="field">
          Adapter
          <input name="adapterId" maxLength={128} list="audit-adapters" />
        </label>
        <datalist id="audit-adapters">
          {adapterIds.map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
        <button type="submit" disabled={busy}>
          Search
        </button>
      </form>
      {busy && (
        <p role="status" className="loading">
          Loading
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {entries &&
        (entries.length ? (
          // biome-ignore lint/a11y/useSemanticElements: The region wraps only the scrollable table.
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to focus and scroll the table.
          <div className="table-scroll" role="region" aria-label="Audit log entries" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {[
                    'Time',
                    'Decision',
                    'Adapter',
                    'Tool',
                    'Action',
                    'Reason code',
                    'Target ID',
                    'Conversation ID',
                  ].map((label) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      <time dateTime={new Date(entry.ts).toISOString()}>
                        {new Date(entry.ts).toLocaleDateString()}
                        <br />
                        {new Date(entry.ts).toLocaleTimeString()}
                      </time>
                    </td>
                    <td>
                      <span className={`badge ${decisionTones[entry.decision] ?? ''}`}>
                        {entry.decision}
                      </span>
                    </td>
                    <td>{entry.adapterId}</td>
                    <td>{entry.tool}</td>
                    <td>{entry.action}</td>
                    <td>{entry.reasonCode}</td>
                    <td className="id">{entry.targetId ?? '—'}</td>
                    <td className="id">{entry.sessionId ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">
            {filter.size > 0
              ? 'No audit log entries match the filters.'
              : 'No requests yet. Entries appear here when a client uses ScopeMCP.'}
          </p>
        ))}
    </main>
  );
}
