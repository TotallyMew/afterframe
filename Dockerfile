ARG AFTERFRAME_SERVICE=web
FROM node:22-bookworm-slim AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/anime-api/package.json apps/anime-api/
COPY apps/web/package.json apps/web/
COPY afterframe/package.json afterframe/
RUN npm ci --ignore-scripts --workspace=@afterframe/shared --workspace=@afterframe/web
COPY packages/shared/ packages/shared/
COPY apps/web/ apps/web/
COPY afterframe/public/art/ afterframe/public/art/
RUN npm run build --workspace=@afterframe/web

FROM node:22-bookworm-slim AS api
WORKDIR /app
ENV NODE_ENV=production AFTERFRAME_HOST=:: PORT=8080 NODE_OPTIONS=--max-old-space-size=256
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/anime-api/package.json apps/anime-api/
COPY apps/web/package.json apps/web/
COPY afterframe/package.json afterframe/
RUN npm ci --omit=dev --ignore-scripts --workspace=@afterframe/shared --workspace=@afterframe/api \
    && install -d -o node -g node /app/afterframe/data
COPY packages/shared/ packages/shared/
COPY afterframe/public/ afterframe/public/
COPY apps/api/ apps/api/
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "require('node:http').get({host:'127.0.0.1',port:process.env.PORT||8080,path:'/api/health',headers:{host:'healthcheck.railway.app'}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node", "apps/api/server.mjs"]

FROM node:22-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production AFTERFRAME_HOST=::
COPY --from=api /app/node_modules/ipaddr.js node_modules/ipaddr.js
COPY apps/api/http-settings.mjs apps/api/http-settings.mjs
COPY apps/api/rate-limit.mjs apps/api/rate-limit.mjs
COPY apps/web/proxy-guard.mjs apps/web/proxy-guard.mjs
COPY apps/web/server.mjs apps/web/server.mjs
COPY --from=web-build /app/apps/web/dist/ apps/web/dist/
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "require('node:http').get({host:'127.0.0.1',port:process.env.PORT||4173,path:'/api/health',headers:{host:'healthcheck.railway.app'}},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node", "apps/web/server.mjs"]

FROM node:22-bookworm-slim AS anime
WORKDIR /app
ENV NODE_ENV=production ANIME_HOST=0.0.0.0 ANIME_PORT=4180
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/anime-api/package.json apps/anime-api/
COPY apps/web/package.json apps/web/
COPY afterframe/package.json afterframe/
RUN npm ci --omit=dev --ignore-scripts --workspace=@afterframe/anime-api
COPY apps/anime-api/ apps/anime-api/
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "require('node:http').get('http://127.0.0.1:4180/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
CMD ["node", "apps/anime-api/server.mjs"]

FROM postgres:18-alpine AS backup
RUN apk add --no-cache nodejs
WORKDIR /app
COPY apps/api/scripts/backup-postgres.mjs apps/api/scripts/backup-postgres.mjs
USER postgres
CMD ["node", "apps/api/scripts/backup-postgres.mjs"]

FROM ${AFTERFRAME_SERVICE} AS runtime
