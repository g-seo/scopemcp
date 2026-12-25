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
        if (current) setError('감사 로그를 불러올 수 없습니다.');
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
        <a href="/ui/">대시보드</a>
      </p>
      <h1>감사 로그</h1>
      <form onSubmit={applyFilter}>
        <label>
          대화 ID <input name="sessionId" maxLength={128} />
        </label>{' '}
        <label>
          결정{' '}
          <select name="decision">
            <option value="">전체</option>
            {decisions.map((decision) => (
              <option key={decision}>{decision}</option>
            ))}
          </select>
        </label>{' '}
        <label>
          어댑터 <input name="adapterId" maxLength={128} />
        </label>{' '}
        <button type="submit" disabled={busy}>
          조회
        </button>
      </form>
      {busy && <p role="status">불러오는 중</p>}
      {error && <p role="alert">{error}</p>}
      {entries &&
        (entries.length ? (
          <table>
            <thead>
              <tr>
                {['시간', '대화 ID', '어댑터', '도구', '작업', '대상 ID', '결정', '사유 코드'].map(
                  (label) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ),
                )}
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
        ) : (
          <p>조건에 맞는 감사 로그가 없습니다.</p>
        ))}
    </main>
  );
}
