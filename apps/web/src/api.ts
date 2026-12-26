export async function api<T>(
  path: string,
  { method = 'GET', body, csrfToken }: { method?: string; body?: object; csrfToken?: string } = {},
): Promise<{ status: number; data: T }> {
  const headers = new Headers();
  if (body) headers.set('Content-Type', 'application/json');
  if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as T };
}

type Session = { user: { id: string; email: string }; csrfToken: string };

export async function loadSession() {
  const { status, data } = await api<Session>('/api/session');
  if (status === 401) {
    const next = window.location.pathname + window.location.search;
    window.location.replace(`/ui/login?next=${encodeURIComponent(next)}`);
    return null;
  }
  if (status !== 200) throw new Error('Session unavailable');
  return data;
}

/** One registered service, as reported by GET /api/status and GET /api/bind. */
export type AdapterStatus = {
  id: string;
  displayName: string;
  configured: boolean;
  /** 'active', 'not_connected', 'not_configured' or 'reauth_required'. */
  status: string;
};

/** GET /api/status. */
export type GatewayStatus = { publicBaseUrl: string; mcpUrl: string; adapters: AdapterStatus[] };

/** A service is usable only when its server configuration exists and its connection is active. */
export function isAdapterAvailable(adapter: AdapterStatus | undefined): boolean {
  return adapter?.configured === true && adapter.status === 'active';
}

const SERVICE_NAMES: Record<string, string> = { notion: 'Notion', gdrive: 'Google Drive' };

/** The display name of a service, even when the server did not report it. */
export function serviceName(adapterId: string, adapters: readonly AdapterStatus[] = []): string {
  return (
    adapters.find(({ id }) => id === adapterId)?.displayName ??
    SERVICE_NAMES[adapterId] ??
    adapterId
  );
}

/** Korean messages for rule save failures returned by the scope save endpoints. */
export function saveErrorMessage(error: string | undefined): string {
  switch (error) {
    case 'resource_unverified':
      return 'Google Drive에서 확인할 수 없는 항목이 있습니다. 휴지통에 있거나 바로가기이거나 접근할 수 없는 항목은 고를 수 없습니다. 선택을 확인하고 다시 저장하세요.';
    case 'adapter_unavailable':
      return '서비스 연결 상태가 바뀌어 새 범위를 추가할 수 없습니다. 대시보드에서 연결 상태를 확인하세요.';
    case 'upstream_unavailable':
      return 'Google Drive에 연결할 수 없습니다. 잠시 후 다시 저장하세요.';
    case 'scope_changed':
      return '그 사이 다른 곳에서 범위가 바뀌었습니다. 페이지를 새로고침한 뒤 다시 저장하세요.';
    default:
      return '저장할 수 없습니다. 다시 시도하세요.';
  }
}
