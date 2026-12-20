# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Control plane image (task M8.3): the API, the web UI it serves, and what a deployment needs to
# prepare its database (Prisma migrations and the restricted runtime role).
#
#   docker build -f deploy/control-plane.Dockerfile -t shipkeep .
#
# Needs BuildKit (the `docker buildx` component): the legacy builder does not know BUILDPLATFORM.
#
# Commands, all without a shell:
#   node main.js                                              the control plane (default)
#   node_modules/.bin/prisma migrate deploy --config prisma.config.ts   apply migrations
#   node postgres/provision-runtime.mjs                       create the restricted API login
#   node setup/ensure-kek.mjs                                 create the key-encryption key once
#
# The base image is pinned by digest (THREAT_MODEL, supply chain); Renovate keeps it current.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG PNPM_VERSION=11.28.6
# Toolchain for the agent binaries that the web build publishes under /install (deploy/build-installer.sh).
ARG GO_IMAGE=golang:1.26-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS go

# JavaScript output does not depend on the CPU, so the build runs once on the builder's platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
# Stamped into the agent binaries; the build context has no git history.
ARG SHIPKEEP_VERSION=dev
ARG SHIPKEEP_COMMIT=unknown
ENV CI=true NX_DAEMON=false GOTOOLCHAIN=local PATH=/usr/local/go/bin:$PATH \
  SHIPKEEP_VERSION=${SHIPKEEP_VERSION} SHIPKEEP_COMMIT=${SHIPKEEP_COMMIT}
COPY --from=go /usr/local/go /usr/local/go
WORKDIR /src
# `pnpm install` installs the git hooks (lefthook), which needs a repository to exist.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare "pnpm@${PNPM_VERSION}" --activate
COPY . .
RUN git init -q . && pnpm install --frozen-lockfile
RUN NODE_ENV=production pnpm exec nx run-many -t build -p web api \
  && pnpm exec nx run api:prune

FROM ${NODE_IMAGE} AS runtime
ARG PNPM_VERSION
# Debian's security fixes published since the base image was built, such as linux-pam's
# CVE-2025-6020 (2026-11-27): the image's scan then passes as soon as Debian fixes a flaw, without
# waiting for a new upstream image. Renovate still moves the base image itself.
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*
# The control plane reports it at /api/v1/health; without it a release would call itself "dev".
ARG SHIPKEEP_VERSION=dev
ENV NODE_ENV=production \
  WEB_DIST_DIR=/app/web/browser \
  SHIPKEEP_VERSION=${SHIPKEEP_VERSION}
WORKDIR /app
# apps/api/dist holds main.js, a pruned package.json and lockfile, and the workspace packages.
COPY --from=build /src/apps/api/dist/ ./
# Native modules (argon2) are installed here, for the platform the image runs on. npm comes with
# the base image and nothing here runs it, so it is deleted: it is absent from the filesystem the
# container runs and that scanners read, though the base layer underneath still carries its files.
RUN corepack enable \
  && corepack prepare "pnpm@${PNPM_VERSION}" --activate \
  && pnpm install --prod --frozen-lockfile \
  && rm -rf /root/.local/share/pnpm /root/.cache \
    /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /src/dist/apps/web/browser ./web/browser
COPY apps/api/prisma ./prisma
COPY apps/api/prisma.config.ts ./
COPY deploy/postgres/runtime-role.sql deploy/postgres/provision-runtime.mjs ./postgres/
COPY deploy/control-plane/ensure-kek.mjs ./setup/
COPY LICENSE NOTICE ./
# Home of the key-encryption key. A volume mounted here starts owned by the service user.
RUN mkdir -p /var/lib/shipkeep /var/lib/shipkeep-registry \
  && chown node:node /var/lib/shipkeep /var/lib/shipkeep-registry \
  && chmod 700 /var/lib/shipkeep && chmod 755 /var/lib/shipkeep-registry
USER node
EXPOSE 3000 7443
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.API_PORT || 3000) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "main.js"]
