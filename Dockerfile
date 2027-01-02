FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/adapter-sdk/package.json packages/adapter-sdk/
COPY packages/core/package.json packages/core/
COPY packages/adapter-notion/package.json packages/adapter-notion/
COPY packages/adapter-gdrive/package.json packages/adapter-gdrive/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build && pnpm --filter @scopemcp/server pm deploy --prod --legacy /out

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_PATH=/data/scopemcp.db \
    WEB_DIST=/app/web
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /src/apps/web/dist ./web
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
