#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# 1. Canonical pointer invariant (repo-docs 0.2.0)
[[ -f AGENTS.md ]] || { echo "Missing AGENTS.md" >&2; exit 1; }
[[ -f CLAUDE.md ]] || { echo "Missing CLAUDE.md" >&2; exit 1; }
if [[ "$(tr -d ' \t\r\n' < CLAUDE.md)" != "@AGENTS.md" ]]; then
  echo "CLAUDE.md must remain a minimal @AGENTS.md pointer" >&2
  exit 1
fi
[[ ! -e GEMINI.md ]] || { echo "Redundant GEMINI.md present; keep rules canonical in AGENTS.md" >&2; exit 1; }

# 2. Skill size budget (<= 500 lines)
SKILL_LINES="$(wc -l < skills/rex-agents/SKILL.md | tr -d ' ')"
if (( SKILL_LINES > 500 )); then
  echo "skills/rex-agents/SKILL.md exceeds 500-line budget (${SKILL_LINES} lines)" >&2
  exit 1
fi

# 3. Portability check: zero hardcoded machine user paths in src/, skills/, scripts/, tests/, or docs/
if grep -RInE '/Users/[A-Za-z0-9_-]+|/home/[A-Za-z0-9_-]+' src skills scripts tests docs >/dev/null 2>&1; then
  echo "Hardcoded user home directory found in src/, skills/, scripts/, tests/, or docs/:" >&2
  grep -RInE '/Users/[A-Za-z0-9_-]+|/home/[A-Za-z0-9_-]+' src skills scripts tests docs >&2
  exit 1
fi

# 4. Offline release archive + install.sh + Homebrew formula rehearsal
TMP_REHEARSAL="$(mktemp -d)"
trap 'rm -rf "$TMP_REHEARSAL"' EXIT

bash scripts/build-release-archive.sh "${TMP_REHEARSAL}/release-dist" >/dev/null
VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"

REX_AGENTS_INSTALL_MODE=offline \
REX_AGENTS_VERSION="$VERSION" \
REX_AGENTS_ARCHIVE_DIR="${TMP_REHEARSAL}/release-dist" \
REX_AGENTS_INSTALL_DIR="${TMP_REHEARSAL}/bin" \
REX_AGENTS_HOME="${TMP_REHEARSAL}/share/rex-agents" \
REX_AGENTS_SKIP_SETUP=1 \
  sh scripts/install.sh >/dev/null

INSTALLED_VER="$("${TMP_REHEARSAL}/bin/rex-agents" --version)"
if [[ "$INSTALLED_VER" != "$VERSION" ]]; then
  echo "Installed rex-agents version mismatch: expected ${VERSION}, got ${INSTALLED_VER}" >&2
  exit 1
fi

bash scripts/write-homebrew-formula.sh "$VERSION" "${TMP_REHEARSAL}/release-dist" "${TMP_REHEARSAL}/rex-agents.rb"
if command -v ruby >/dev/null 2>&1; then
  ruby -c "${TMP_REHEARSAL}/rex-agents.rb" >/dev/null
fi

echo "All repository constraints and offline install/Homebrew rehearsals passed."
