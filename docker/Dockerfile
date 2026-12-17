# syntax=docker/dockerfile:1
# icloud-mcp-server, VPS mode: Node server + Python sidecar (pyicloud) in one non-root container.
# Build from the repository root:  docker build -f docker/Dockerfile -t icloud-mcp-server:local .
# Multi-arch (linux/amd64, linux/arm64):
#   docker buildx build --platform linux/amd64,linux/arm64 -f docker/Dockerfile -t icloud-mcp-server:local .

ARG NODE_IMAGE=node:22-bookworm-slim

# ---- Stage 1: TypeScript build. Runs on the build machine's own arch (the output is plain JS, no native addon). ----
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ---- Stage 2: Python venv with hash-pinned wheels only (no compiler, no sdist). ----
# Same base and same system python3 (3.11) as the final image, so the venv's interpreter path is valid there.
FROM ${NODE_IMAGE} AS sidecar
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
COPY sidecar/requirements.lock /tmp/requirements.lock
RUN python3 -m venv /opt/sidecar \
 && /opt/sidecar/bin/python -m pip install --no-cache-dir --upgrade pip \
 && /opt/sidecar/bin/python -m pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/requirements.lock \
 && /opt/sidecar/bin/python -m pip uninstall -y pip \
 && find /opt/sidecar -name __pycache__ -type d -prune -exec rm -rf {} +

# ---- Stage 3: runtime. No build tools, no pip, no secrets. ----
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="icloud-mcp-server" \
      org.opencontainers.image.description="MCP server for iCloud, VPS mode (Node + Python sidecar)" \
      org.opencontainers.image.source="https://github.com/tao-clstr/icloud-mcp-server" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 icloud \
 && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin icloud \
 && mkdir -p /data \
 && chown 10001:10001 /data \
 && chmod 0700 /data

WORKDIR /app
COPY --from=build   /src/dist         ./dist
COPY --from=build   /src/node_modules ./node_modules
COPY --from=build   /src/package.json ./package.json
COPY sidecar/icloud_mcp_sidecar       ./sidecar/icloud_mcp_sidecar
COPY --from=sidecar /opt/sidecar      /opt/sidecar
COPY LICENSE NOTICE                   ./
# `icloud-mcp-server` on the PATH, so `docker compose exec icloud-mcp icloud-mcp-server setup --mode vps` works.
RUN chmod 0755 /app/dist/index.js && ln -s /app/dist/index.js /usr/local/bin/icloud-mcp-server

ENV NODE_ENV=production \
    ICLOUD_MCP_DATA_DIR=/data \
    ICLOUD_MCP_SIDECAR_PYTHON=/opt/sidecar/bin/python \
    ICLOUD_MCP_HOST=0.0.0.0 \
    PORT=3000 \
    PYTHONPATH=/app/sidecar \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

USER 10001:10001
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "dist/index.js", "vps", "healthcheck"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js", "vps", "serve"]
