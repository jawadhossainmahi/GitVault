# syntax=docker/dockerfile:1
# GitVault: one image, two processes (web, worker). See docs/10-deployment.md.

# ---------- build: install exact deps (no install scripts), test-free production build
FROM node:26-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/contracts/package.json packages/contracts/
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build \
 # Runtime needs only the two native modules; everything else is bundled into dist/.
 && mkdir -p /runtime/node_modules/@node-rs \
 && cp -r node_modules/better-sqlite3 /runtime/node_modules/ \
 && rm -rf /runtime/node_modules/better-sqlite3/deps /runtime/node_modules/better-sqlite3/src \
 && find /runtime/node_modules/better-sqlite3/prebuilds -name '*.node' ! -name 'linux-*' -delete \
 && cp -r node_modules/@node-rs/argon2 /runtime/node_modules/@node-rs/ \
 && cp -r node_modules/@node-rs/argon2-linux-* /runtime/node_modules/@node-rs/

# ---------- runtime
FROM node:26-bookworm-slim
# git: the sync engine uses the real git CLI. tini: proper signal handling / zombie reaping for git children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data/db /data/mirrors \
 && chown -R node:node /data \
 && chmod 0700 /data/db /data/mirrors
WORKDIR /app
COPY --from=build --chown=node:node /runtime/node_modules ./node_modules
COPY --from=build --chown=node:node /src/dist ./dist
RUN chmod 0500 /app/dist/bin/git-askpass

ENV NODE_ENV=production \
    GITVAULT_PORT=8080 \
    GITVAULT_BIND_HOST=0.0.0.0 \
    GITVAULT_DB_PATH=/data/db/gitvault.sqlite \
    GITVAULT_MIRRORS_DIR=/data/mirrors \
    GITVAULT_MASTER_KEY_FILE=/run/secrets/master_key \
    GITVAULT_MIGRATIONS_DIR=/app/dist/drizzle \
    GITVAULT_WEB_DIST=/app/dist/web \
    GITVAULT_ASKPASS_PATH=/app/dist/bin/git-askpass

USER node
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server/main.mjs"]
