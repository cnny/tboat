# TBoat Open-Source Self-Hosted Multi-Stage Dockerfile
# Single-company Zero-LLM-Server control plane + Admin SPA
# Build context: repository root (`docker build -t tboat-server:latest .`)

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/design-system/package.json packages/design-system/
COPY apps/server/package.json apps/server/
COPY apps/admin/package.json apps/admin/

RUN npm ci --ignore-scripts \
  --workspace=@tboat/protocol \
  --workspace=@tboat/design-system \
  --workspace=@tboat/server \
  --workspace=@tboat/admin \
  --include-workspace-root

COPY packages/protocol packages/protocol
COPY packages/design-system packages/design-system
COPY apps/server apps/server
COPY apps/admin apps/admin

RUN npm run build --workspace=@tboat/protocol \
  && npm run build --workspace=@tboat/design-system \
  && npm run build --workspace=@tboat/server \
  && npm run build --workspace=@tboat/admin

FROM node:22-alpine AS prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/

RUN npm ci --omit=dev --ignore-scripts \
  --workspace=@tboat/protocol \
  --workspace=@tboat/server \
  --include-workspace-root

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3100
ENV TBOAT_DEPLOYMENT_MODE=single_company
ENV ADMIN_DIST_DIR=/app/apps/admin/dist

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY LICENSE LICENSE-APACHE LICENSE-AGPL-3.0 ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/admin/dist ./apps/admin/dist

USER node
EXPOSE 3100

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/api/v1/health').then((r)=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"

CMD ["node", "apps/server/dist/index.js"]
