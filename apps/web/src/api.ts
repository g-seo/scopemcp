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
      return 'Some Google Drive items cannot be verified. Items in the trash, shortcuts, and items you cannot access cannot be selected. Check your selection and save again.';
    case 'adapter_unavailable':
      return 'A service connection changed, so new scopes cannot be added. Check the service connections in the dashboard.';
    case 'upstream_unavailable':
      return 'Cannot reach Google Drive. Save again in a moment.';
    case 'scope_changed':
      return 'The scope was changed elsewhere in the meantime. Refresh the page and save again.';
    default:
      return 'Cannot save. Try again.';
  }
}
