import type { Hono } from 'hono';

export function assetsUi(assets: Fetcher) {
  const fetchAsset = async (request: Request, pathname: string) => {
    const url = new URL(request.url);
    url.pathname = pathname;
    const response = await assets.fetch(new Request(url, request));
    return new Response(response.body, response);
  };

  return (app: Hono) => {
    app.get('/ui/*', async (c, next) => {
      const path = c.req.path.replace(/^\/ui/, '');
      if (path && path !== '/') {
        const response = await fetchAsset(c.req.raw, path);
        if (response.status !== 404) return response;
        await response.body?.cancel();
      }
      return next();
    });
    app.get('/ui/assets/*', (c) => c.notFound());
    app.get('/ui/*', (c) => fetchAsset(c.req.raw, '/index.html'));
  };
}
