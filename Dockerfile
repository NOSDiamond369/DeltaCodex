FROM node:22-bookworm-slim

ARG CODEX_VERSION=0.172.0
ENV NODE_ENV=production \
    CODEX_HOME=/data/codex \
    CODEX_WORKSPACE=/workspace \
    HOST=0.0.0.0 \
    PORT=3080

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 build-essential bubblewrap ripgrep \
    && rm -rf /var/lib/apt/lists/*

RUN npm install --global "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=node:node . .
RUN chmod 755 /app/scripts/git-credential-helper.mjs /app/scripts/siwc-login.mjs \
    && mkdir -p /data/codex /workspace \
    && chown -R node:node /app /data /workspace

USER node
EXPOSE 3080
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl --fail --silent http://127.0.0.1:3080/health || exit 1

CMD ["node", "server.js"]
