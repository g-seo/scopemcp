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
      <p>
        <a href="/ui/">Dashboard</a>
      </p>
      <h1>Audit log</h1>
      <form onSubmit={applyFilter}>
        <label>
          Conversation ID <input name="sessionId" maxLength={128} />
        </label>{' '}
        <label>
          Decision{' '}
          <select name="decision">
            <option value="">All</option>
            {decisions.map((decision) => (
              <option key={decision}>{decision}</option>
            ))}
          </select>
        </label>{' '}
        <label>
          Adapter <input name="adapterId" maxLength={128} />
        </label>{' '}
        <button type="submit" disabled={busy}>
          Search
        </button>
      </form>
      {busy && <p role="status">Loading</p>}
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
                    'Conversation ID',
                    'Adapter',
                    'Tool',
                    'Action',
                    'Target ID',
                    'Decision',
                    'Reason code',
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
                    <td>{new Date(entry.ts).toLocaleString()}</td>
                    <td>{entry.sessionId ?? '—'}</td>
                    <td>{entry.adapterId}</td>
                    <td>{entry.tool}</td>
                    <td>{entry.action}</td>
                    <td>{entry.targetId ?? '—'}</td>
                    <td>{entry.decision}</td>
                    <td>{entry.reasonCode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>No audit log entries match the filters.</p>
        ))}
    </main>
  );
}
