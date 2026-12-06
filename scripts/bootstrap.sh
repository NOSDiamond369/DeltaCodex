#!/usr/bin/env bash
set -Eeuo pipefail

# DeltaCodex native bootstrap for Debian/Ubuntu and ChromeOS Linux (Crostini).
# Installs the complete official Codex standalone release in a system-readable
# location so Codex's restricted bwrap namespace can resolve its companion
# resources. It never changes Codex permission profiles or workspace roots.

CODEX_INSTALL_ROOT="${CODEX_INSTALL_ROOT:-/usr/local/lib/deltacodex/codex}"
CODEX_LINK="${CODEX_LINK:-/usr/local/bin/codex}"
PACKAGE_ARCH=""

fail() { printf 'DeltaCodex bootstrap: ERROR: %s\n' "$*" >&2; exit 1; }
info() { printf 'DeltaCodex bootstrap: %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "Required command not found: $1"; }

[[ "$(uname -s)" == Linux ]] || fail "This bootstrap currently supports Linux only."
[[ "$(id -u)" -ne 0 ]] || fail "Run as your normal user, not root."
need curl
need install
need readlink
need node

case "$(uname -m)" in
  x86_64|amd64) PACKAGE_ARCH="x86_64-unknown-linux-musl" ;;
  aarch64|arm64) PACKAGE_ARCH="aarch64-unknown-linux-musl" ;;
  *) fail "Unsupported Linux architecture: $(uname -m)" ;;
esac

if ! command -v bwrap >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    need sudo
    info "Installing the system bubblewrap dependency."
    sudo apt-get update
    sudo apt-get install -y bubblewrap
  else
    fail "bubblewrap is missing. Install it with your distribution package manager, then rerun this script."
  fi
fi

if ! command -v codex >/dev/null 2>&1; then
  info "Installing the official Codex standalone CLI."
  curl -fsSL https://chatgpt.com/codex/install.sh \
    | CODEX_INSTALLER_USE_RELEASES_OPENAI_COM=false sh
fi

CODEX_LAUNCHER="$(command -v codex || true)"
if [[ -z "$CODEX_LAUNCHER" && -x "$HOME/.local/bin/codex" ]]; then
  CODEX_LAUNCHER="$HOME/.local/bin/codex"
fi
[[ -n "$CODEX_LAUNCHER" ]] || fail "Codex installer completed but no launcher was found on PATH or at ~/.local/bin/codex."
CODEX_REAL="$(readlink -f "$CODEX_LAUNCHER")"
[[ -x "$CODEX_REAL" ]] || fail "Codex launcher target is not executable: $CODEX_REAL"

RELEASE_DIR="$(dirname -- "$(dirname -- "$CODEX_REAL")")"
PACKAGE_JSON="$RELEASE_DIR/codex-package.json"
[[ -f "$PACKAGE_JSON" ]] || fail "The Codex standalone package manifest is missing beside the executable: $PACKAGE_JSON"

PACKAGE_VERSION="$(node -p "require('$PACKAGE_JSON').version" 2>/dev/null || true)"
if [[ -z "$PACKAGE_VERSION" ]]; then
  PACKAGE_VERSION="$(basename -- "$RELEASE_DIR")"
  PACKAGE_VERSION="${PACKAGE_VERSION%-${PACKAGE_ARCH}}"
fi

RESOURCE_HELPER="$RELEASE_DIR/codex-resources/bwrap"
[[ -x "$RESOURCE_HELPER" ]] || fail "The complete Codex release is missing its bundled sandbox helper: $RESOURCE_HELPER"

TARGET="$CODEX_INSTALL_ROOT/$PACKAGE_VERSION-$PACKAGE_ARCH"
info "Installing complete Codex release $PACKAGE_VERSION at $TARGET"
sudo install -d -m 0755 "$CODEX_INSTALL_ROOT"
if [[ ! -d "$TARGET" ]]; then
  STAGING="$CODEX_INSTALL_ROOT/.staging-$PACKAGE_VERSION-$$"
  sudo rm -rf "$STAGING"
  sudo install -d -m 0755 "$STAGING"
  sudo cp -a "$RELEASE_DIR/." "$STAGING/"
  sudo chmod -R a+rX "$STAGING"
  sudo mv "$STAGING" "$TARGET"
fi

[[ -x "$TARGET/bin/codex" ]] || fail "Installed Codex executable is missing."
[[ -x "$TARGET/codex-resources/bwrap" ]] || fail "Installed Codex sandbox helper is missing."

sudo ln -sfn "$TARGET/bin/codex" "$CODEX_LINK"

info "Codex executable: $CODEX_LINK"
info "Bundled sandbox helper: $TARGET/codex-resources/bwrap"
info "System bubblewrap: $(command -v bwrap)"
"$CODEX_LINK" --version

cat <<EOF

Bootstrap complete.

Start DeltaCodex with:
  CODEX_BIN=$CODEX_LINK npm start

The Codex release and its companion resources are installed together.
Workspace restrictions remain unchanged.
EOF
