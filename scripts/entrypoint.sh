#!/bin/sh
set -eu

mkdir -p /data/codex /data/app /workspace /srv/dex
if [ ! -f /data/app/.permissions-v1 ]; then
  legacy_metadata=/data/codex/deltacodex-siwc.json
  if [ -f "$legacy_metadata" ]; then
    chown root:node "$legacy_metadata"
    chmod 0600 "$legacy_metadata"
  fi
  chown -R 10001:1000 /data/codex /workspace
  chown root:node /data/codex /workspace /data/app
  chmod 2770 /data/codex /workspace
  chmod 0750 /data/app
  if [ -d /data/codex/git-home ]; then
    chown root:node /data/codex/git-home
    chmod 2770 /data/codex/git-home
  fi
  if [ -d /workspace/.deltacodex-uploads ]; then
    chown root:node /workspace/.deltacodex-uploads
    chmod 2770 /workspace/.deltacodex-uploads
  fi
  if [ -f "$legacy_metadata" ]; then
    chown root:node "$legacy_metadata"
    chmod 0600 "$legacy_metadata"
  fi
  : > /data/app/.permissions-v1
  chown root:node /data/app/.permissions-v1
  chmod 0640 /data/app/.permissions-v1
fi

# Keep Dex worker projects in their own volume, outside /workspace and outside
# every public document root. Each Codex worker turn receives one child path.
if [ ! -f /srv/dex/.permissions-v1 ]; then
  chown -R 10001:1000 /srv/dex
  chown root:node /srv/dex
  chmod 2770 /srv/dex
  : > /srv/dex/.permissions-v1
  chown root:node /srv/dex/.permissions-v1
  chmod 0640 /srv/dex/.permissions-v1
fi

exec "$@"
