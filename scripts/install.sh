#!/bin/sh
# Install rex-agents on macOS or Linux and register its skill across installed coding harnesses.
#
#   curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh
#
# Environment:
#   REX_AGENTS_VERSION       version to install, without leading "v" (default: latest release)
#   REX_AGENTS_INSTALL_DIR   directory for the rex-agents launcher (default: $HOME/.local/bin)
#   REX_AGENTS_HOME          directory for unpacked runtime files (default: $HOME/.local/share/rex-agents)
#   REX_AGENTS_SKIP_SETUP    set to 1 to skip running `rex-agents setup` after install
#   REX_AGENTS_INSTALL_MODE  set to "offline" with REX_AGENTS_ARCHIVE_DIR for local CI rehearsal
set -eu

REPO="DiversioTeam/rex-agents"
INSTALL_DIR="${REX_AGENTS_INSTALL_DIR:-${HOME}/.local/bin}"
APP_HOME="${REX_AGENTS_HOME:-${HOME}/.local/share/rex-agents}"
VERSION="${REX_AGENTS_VERSION:-}"
MODE="${REX_AGENTS_INSTALL_MODE:-online}"
ARCHIVE_DIR="${REX_AGENTS_ARCHIVE_DIR:-}"
SKIP_SETUP="${REX_AGENTS_SKIP_SETUP:-0}"

fail() {
  echo "rex-agents install: $1" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || fail "'$1' is required but not installed"
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2" || return 1
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1" || return 1
  else
    fail "either 'curl' or 'wget' is required"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    fail "either 'sha256sum' or 'shasum' is required to verify the download"
  fi
}

case "$(uname -s)" in
  Darwin | Linux) ;;
  *) fail "unsupported operating system: $(uname -s); rex-agents supports macOS and Linux" ;;
esac

require tar

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

if [ "$MODE" = "offline" ]; then
  [ -n "$VERSION" ] || fail "REX_AGENTS_VERSION is required in offline mode"
  [ -n "$ARCHIVE_DIR" ] || fail "REX_AGENTS_ARCHIVE_DIR is required in offline mode"
  VERSION="${VERSION#v}"
  ARCHIVE="rex-agents_${VERSION}.tar.gz"
  cp "${ARCHIVE_DIR}/${ARCHIVE}" "${WORK_DIR}/${ARCHIVE}" || fail "missing ${ARCHIVE_DIR}/${ARCHIVE}"
  cp "${ARCHIVE_DIR}/checksums.txt" "${WORK_DIR}/checksums.txt" || fail "missing ${ARCHIVE_DIR}/checksums.txt"
else
  if [ -z "$VERSION" ]; then
    REL_JSON="${WORK_DIR}/latest.json"
    if download "https://api.github.com/repos/${REPO}/releases/latest" "$REL_JSON"; then
      VERSION="$(sed -n 's/.*"tag_name"[ ]*:[ ]*"v\{0,1\}\([^"]*\)".*/\1/p' "$REL_JSON" | head -n 1)"
    fi
  fi

  if [ -z "$VERSION" ]; then
    # Fallback to public npm if no GitHub Release has been tagged yet.
    if command -v npm >/dev/null 2>&1; then
      echo "rex-agents install: installing @diversio/rex-agents via npm..."
      npm install -g @diversio/rex-agents || fail "npm global install failed"
      if [ "$SKIP_SETUP" != "1" ] && command -v rex-agents >/dev/null 2>&1; then
        rex-agents setup
      fi
      exit 0
    fi
    fail "could not determine latest GitHub release; set REX_AGENTS_VERSION or install via npm"
  fi

  VERSION="${VERSION#v}"
  ARCHIVE="rex-agents_${VERSION}.tar.gz"
  BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"

  echo "rex-agents install: downloading v${VERSION}"
  download "${BASE_URL}/${ARCHIVE}" "${WORK_DIR}/${ARCHIVE}" || fail "failed to download ${BASE_URL}/${ARCHIVE}"
  download "${BASE_URL}/checksums.txt" "${WORK_DIR}/checksums.txt" || fail "failed to download ${BASE_URL}/checksums.txt"
fi

EXPECTED_SHA="$(awk -v archive="$ARCHIVE" '$2 == archive {print $1}' "${WORK_DIR}/checksums.txt")"
[ -n "$EXPECTED_SHA" ] || fail "no checksum published for ${ARCHIVE}"
ACTUAL_SHA="$(sha256_of "${WORK_DIR}/${ARCHIVE}")"
if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
  fail "checksum mismatch for ${ARCHIVE}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"
fi

tar -xzf "${WORK_DIR}/${ARCHIVE}" -C "$WORK_DIR" --no-same-owner || fail "failed to extract ${ARCHIVE}"
[ -x "${WORK_DIR}/rex-agents/bin/rex-agents" ] || fail "${ARCHIVE} did not contain rex-agents/bin/rex-agents"

PARENT_HOME="$(dirname "$APP_HOME")"
mkdir -p "$PARENT_HOME" "$INSTALL_DIR" || fail "could not create install directories"

STAGE_APP="$(mktemp -d "${PARENT_HOME}/.rex-agents-app.XXXXXX")" || fail "could not stage app in ${PARENT_HOME}"
cp -R "${WORK_DIR}/rex-agents/bin" "${WORK_DIR}/rex-agents/libexec" "$STAGE_APP/"
rm -rf "$APP_HOME"
mv "$STAGE_APP" "$APP_HOME"

# Atomically link launcher inside INSTALL_DIR on the same filesystem.
STAGE_LINK="${INSTALL_DIR}/.rex-agents.link.$$"
rm -f "$STAGE_LINK"
ln -s "${APP_HOME}/bin/rex-agents" "$STAGE_LINK"
mv -f "$STAGE_LINK" "${INSTALL_DIR}/rex-agents"

echo "rex-agents install: installed v${VERSION} to ${INSTALL_DIR}/rex-agents"

if [ "$SKIP_SETUP" != "1" ]; then
  if "${INSTALL_DIR}/rex-agents" setup; then
    echo "rex-agents install: global agent skills configured"
  else
    echo "rex-agents install: installed binary, but automatic 'rex-agents setup' skipped (ensure Node.js 20+ is installed, then run 'rex-agents setup')" >&2
  fi
fi

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo ""
    echo "rex-agents install: ${INSTALL_DIR} is not on your PATH; add this to your shell profile:"
    echo "    export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
