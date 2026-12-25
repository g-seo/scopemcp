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
