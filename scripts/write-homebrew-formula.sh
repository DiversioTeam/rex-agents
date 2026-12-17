#!/usr/bin/env bash
# Generate Formula/rex-agents.rb for DiversioTeam/homebrew-tap from a built release-dist directory.
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <version> <release-dist-dir> <output-formula.rb>" >&2
  exit 2
fi

VERSION="${1#v}"
DIST_DIR="$2"
OUT_RB="$3"
ARCHIVE="rex-agents_${VERSION}.tar.gz"
CHECKSUM_FILE="${DIST_DIR}/checksums.txt"

[[ -f "$CHECKSUM_FILE" ]] || { echo "Missing ${CHECKSUM_FILE}" >&2; exit 1; }
SHA="$(awk -v archive="$ARCHIVE" '$2 == archive {print $1}' "$CHECKSUM_FILE")"
[[ -n "$SHA" ]] || { echo "Missing checksum for ${ARCHIVE} in ${CHECKSUM_FILE}" >&2; exit 1; }

mkdir -p "$(dirname "$OUT_RB")"
cat > "$OUT_RB" <<RUBY
class RexAgents < Formula
  desc "Cross-harness peer discovery, messaging, spawning, and fan-out for AI coding agents in Rex"
  homepage "https://github.com/DiversioTeam/rex-agents"
  url "https://github.com/DiversioTeam/rex-agents/releases/download/v${VERSION}/${ARCHIVE}"
  version "${VERSION}"
  sha256 "${SHA}"
  license "MIT"

  # Intentionally omits \`depends_on "node"\` so Homebrew does not link a competing
  # Node binary ahead of pnpm/fnm/nvm-managed developer toolchains.
  def install
    libexec.install Dir["libexec/*"]
    (bin/"rex-agents").write <<~SH
      #!/bin/sh
      set -eu
      node="\$(command -v node || true)"
      if [ -z "\$node" ]; then
        for candidate in "\${PNPM_HOME:-}/node" "\${PNPM_HOME:-}/bin/node" "\$HOME/.local/share/pnpm/node" "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
          [ -n "\$candidate" ] && [ -x "\$candidate" ] && node="\$candidate" && break
        done
      fi
      major="\$([ -n "\$node" ] && "\$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
      case "\$major" in ''|*[!0-9]*) major=0 ;; esac
      if [ "\$major" -lt 20 ]; then
        echo "rex-agents requires Node.js 20+; install it with pnpm env use --global 22 (or fnm/nvm/brew)" >&2
        exit 1
      fi
      exec "\$node" "#{opt_libexec}/dist/src/cli.js" "\$@"
    SH
  end

  def caveats
    <<~EOS
      Register the rex-agents skill across your installed coding harnesses once:
        rex-agents setup
        rex-agents doctor
    EOS
  end

  test do
    output = shell_output("#{bin}/rex-agents --version 2>&1; true")
    assert_match(/\\A(#{Regexp.escape(version.to_s)}|rex-agents requires Node\\.js 20\\+)/, output)
  end
end
RUBY
