#!/bin/sh
set -eu

mkdir -p /data/codex /data/app /workspace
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

exec "$@"
