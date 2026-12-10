# syntax=docker/dockerfile:1
# Build context: repository root.
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo

# ---- dependencies (cached unless manifests change)
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@app/api..."

# ---- embedding model, downloaded once at build time (pinned revision + sha256 check)
FROM deps AS models
COPY apps/api/scripts/fetch-model.mjs apps/api/scripts/
RUN cd apps/api && node scripts/fetch-model.mjs /models

# ---- test image: full dev deps + sources. `docker compose --profile test run --rm test`
FROM deps AS test
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY --from=models /models /models
ENV EMBED_MODEL_DIR=/models EMBED_ALLOW_REMOTE=false
WORKDIR /repo/apps/api
CMD ["pnpm", "test"]

# ---- build
FROM test AS build
RUN pnpm build
WORKDIR /repo
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @app/api deploy --prod /out

# ---- runtime (api, worker and migrate all use this image)
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production BLOB_DIR=/data/blobs EMBED_MODEL_DIR=/app/models EMBED_ALLOW_REMOTE=false
WORKDIR /app
COPY --from=models /models ./models
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/migrations ./migrations
RUN mkdir -p /data/blobs && chown -R node:node /data
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
