FROM node:24.22.3-bookworm-slim AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

ARG BOARD_PACKAGE
RUN --mount=type=bind,target=/source \
    if [ -n "$BOARD_PACKAGE" ]; then \
      set -eu; \
      board_dir="$(realpath node_modules/@vercel/board)"; \
      mkdir /tmp/board-package; \
      tar -xzf "/source/$BOARD_PACKAGE" --strip-components=1 -C /tmp/board-package; \
      node -e 'const assert = require("node:assert/strict"); const locked = require(process.argv[1]); const packed = require(process.argv[2]); for (const key of ["name", "version", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta"]) assert.deepEqual(packed[key], locked[key], key)' "$board_dir/package.json" /tmp/board-package/package.json; \
      rm -r "$board_dir"; \
      mv /tmp/board-package "$board_dir"; \
    fi

FROM node:24.22.3-bookworm-slim
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="board (self-hosted)" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.source="https://github.com/mfroembgen/board"
WORKDIR /app
ENV NODE_ENV=production PORT=8080 BOARD_DIR=/data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY bin/gitlab-directory.ts ./bin/gitlab-directory.ts
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
VOLUME /data
CMD ["node", "src/server.ts"]
