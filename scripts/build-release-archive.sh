#!/usr/bin/env bash
# Build the portable release archive `rex-agents_<version>.tar.gz` + `checksums.txt`
# consumed by both `scripts/install.sh` (curl | sh) and `DiversioTeam/homebrew-tap`.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

OUT_DIR="${1:-${ROOT_DIR}/release-dist}"
VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"

if [[ ! -f "dist/src/cli.js" ]]; then
  pnpm run build
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

PKG_STAGE="${STAGE_DIR}/rex-agents"
mkdir -p "${PKG_STAGE}/bin" "${PKG_STAGE}/libexec/dist" "${PKG_STAGE}/libexec/skills"

cp -R dist/src "${PKG_STAGE}/libexec/dist/src"
cp -R skills/rex-agents "${PKG_STAGE}/libexec/skills/rex-agents"
cp package.json README.md LICENSE CHANGELOG.md "${PKG_STAGE}/libexec/"

cat > "${PKG_STAGE}/bin/rex-agents" <<'SH'
#!/bin/sh
set -eu

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    "${PNPM_HOME:-}/node" \
    "${PNPM_HOME:-}/bin/node" \
    "${HOME}/.local/share/pnpm/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node || true)"
MAJOR="$( [ -n "$NODE_BIN" ] && "$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true )"
case "$MAJOR" in ''|*[!0-9]*) MAJOR=0 ;; esac
if [ "$MAJOR" -lt 20 ]; then
  echo "rex-agents requires Node.js 20+ (found: ${NODE_BIN:-none}). Install Node 20+ via pnpm, fnm, nvm, or your package manager." >&2
  exit 1
fi

SELF="$0"
while [ -L "$SELF" ]; do
  DIR="$(CDPATH='' cd -- "$(dirname -- "$SELF")" && pwd)"
  TARGET="$(readlink "$SELF")"
  case "$TARGET" in
    /*) SELF="$TARGET" ;;
    *)  SELF="${DIR}/${TARGET}" ;;
  esac
done
BIN_DIR="$(CDPATH='' cd -- "$(dirname -- "$SELF")" && pwd)"
LIBEXEC_DIR="$(CDPATH='' cd -- "${BIN_DIR}/../libexec" && pwd)"

exec "$NODE_BIN" "${LIBEXEC_DIR}/dist/src/cli.js" "$@"
SH
chmod 755 "${PKG_STAGE}/bin/rex-agents"

ARCHIVE_NAME="rex-agents_${VERSION}.tar.gz"
tar -czf "${OUT_DIR}/${ARCHIVE_NAME}" -C "$STAGE_DIR" rex-agents

(
  cd "$OUT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$ARCHIVE_NAME" > checksums.txt
  else
    shasum -a 256 "$ARCHIVE_NAME" > checksums.txt
  fi
)

echo "Built ${OUT_DIR}/${ARCHIVE_NAME} and checksums.txt"
