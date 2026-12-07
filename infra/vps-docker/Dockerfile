# syntax=docker/dockerfile:1.7
#
# SYNAPSE images for the Docker-tenant VPS deployment (ADR-0014).
#
# Build context is the repository root, taken from `git archive` (see
# build-images.sh) so only committed files can reach the image. Two targets:
#
#   app  one image for api / sync / migrate / mcp (same tree, different command)
#   web  nginx serving the Vite bundle and proxying /trpc /api /sync
#
# Versions mirror mise.toml (Node) and infra/vps/setup.sh (pnpm).
ARG NODE_VERSION=22.22.3

FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION=11.2.1
ENV CI=true
RUN npm install -g "pnpm@${PNPM_VERSION}" >/dev/null
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile

# The web bundle bakes the public origin in at build time (apps/web reads
# import.meta.env.VITE_API_URL / VITE_SYNC_URL), so both are required.
ARG VITE_API_URL
ARG VITE_SYNC_URL
RUN test -n "${VITE_API_URL}" && test -n "${VITE_SYNC_URL}" \
  || (echo "VITE_API_URL and VITE_SYNC_URL build args are required" >&2; exit 1)
RUN VITE_API_URL="${VITE_API_URL}" VITE_SYNC_URL="${VITE_SYNC_URL}" \
  pnpm exec turbo run build \
    --filter=@synapse/api --filter=@synapse/sync --filter=@synapse/web --filter=@synapse/mcp

# ---- app: api / sync / migrate / mcp ----------------------------------------
# The whole built workspace is kept (dev deps included) because the migrate
# job runs `tsc -b && drizzle-kit migrate`, exactly like infra/vps/deploy.sh.
# NODE_ENV is deliberately left unset to match the systemd deployment.
FROM node:${NODE_VERSION}-bookworm-slim AS app
ARG PNPM_VERSION=11.2.1
RUN npm install -g "pnpm@${PNPM_VERSION}" >/dev/null
# WORKDIR alone would leave /app itself root-owned (COPY --chown only covers
# what it copies); pnpm writes a scratch file into the workspace root.
RUN install -d -o node -g node /app
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node

# ---- web: static bundle + reverse proxy --------------------------------------
FROM nginx:1.27-alpine AS web
COPY infra/vps-docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
