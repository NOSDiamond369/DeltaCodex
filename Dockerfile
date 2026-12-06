FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    CODEX_HOME=/data/codex \
    APP_DATA=/data/app \
    CODEX_WORKSPACE=/workspace \
    DEX_ROOT=/srv/dex \
    CODEX_UID=10001 \
    CODEX_GID=1000 \
    HOST=0.0.0.0 \
    PORT=3080

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 build-essential bubblewrap ripgrep passwd \
    && rm -rf /var/lib/apt/lists/*

# Follow the current stable Codex CLI release at image-build time.
# DeltaCodex integrates through app-server capability discovery, not a CLI version pin.
RUN getent group node | grep -q ':1000:' \
    && useradd --system --uid 10001 --gid 1000 --home-dir /home/codex --shell /usr/sbin/nologin codex \
    && npm install --global @openai/codex@latest \
    && npm cache clean --force

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=node:node . .
RUN chmod 755 /app/scripts/git-credential-helper.mjs /app/scripts/siwc-login.mjs /app/scripts/entrypoint.sh \
    && mkdir -p /data/codex /data/app /workspace /srv/dex \
    && chown -R node:node /app /data /workspace /srv/dex \
    && chmod 2770 /data/codex /workspace /srv/dex \
    && chmod 0750 /data/app

USER root:node
ENTRYPOINT ["/app/scripts/entrypoint.sh"]
EXPOSE 3080
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl --fail --silent http://127.0.0.1:3080/health || exit 1

CMD ["node", "server.js"]
