# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY scripts/verify-deps.mjs ./scripts/verify-deps.mjs
RUN node scripts/verify-deps.mjs

COPY tsconfig.server.json ./
COPY server ./server
COPY src/types ./src/types
RUN npx tsc -p tsconfig.server.json

# تقليم تبعيات التطوير مع الإبقاء على قفل التبعيات للتحقق
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# الاعتماد على fetch المدمج في Node 22 للتحقق من الصحة دون تثبيت curl
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --chown=node:node --from=build /app/package.json ./package.json
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist-server ./dist-server

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist-server/server/server.js"]
