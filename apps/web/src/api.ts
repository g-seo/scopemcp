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
