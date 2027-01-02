import { html, raw } from 'hono/html';
import { pageHead } from './page-style.js';

export function setupBlockedResponse(
  request: Request,
  {
    error,
    message,
    title,
    fixes,
  }: { error: string; message: string; title: string; fixes: string[] },
): Response {
  const { pathname } = new URL(request.url);
  const headers = { 'Cache-Control': 'no-store' };
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    (pathname === '/' || pathname === '/ui' || pathname.startsWith('/ui/'))
  ) {
    const body = html`<!doctype html><html lang="en">
      <head>${raw(pageHead(String(html`${title}`)))}</head>
      <body><main><h1>${title}</h1><p>${message}</p>
      <ul>${fixes.map((fix) => html`<li>${fix}</li>`)}</ul></main></body></html>`;
    return new Response(request.method === 'HEAD' ? null : String(body), {
      status: 503,
      headers: { ...headers, 'Content-Type': 'text/html; charset=UTF-8' },
    });
  }
  return Response.json({ error, message }, { status: 503, headers });
}
