import { useEffect, useState } from 'react';

type GatewayStatus = 'checking' | 'ok' | 'unavailable';

const statusLabels: Record<GatewayStatus, string> = {
  checking: '확인 중',
  ok: '정상',
  unavailable: '연결할 수 없음',
};

export function App() {
  const [status, setStatus] = useState<GatewayStatus>('checking');

  useEffect(() => {
    const controller = new AbortController();
    fetch('/healthz', { signal: controller.signal })
      .then((res) => setStatus(res.ok ? 'ok' : 'unavailable'))
      .catch(() => {
        if (!controller.signal.aborted) setStatus('unavailable');
      });
    return () => controller.abort();
  }, []);

  return (
    <main>
      <h1>ScopeMCP</h1>
      <p>게이트웨이 상태: {statusLabels[status]}</p>
    </main>
  );
}
