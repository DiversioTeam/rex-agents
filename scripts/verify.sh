#!/usr/bin/env bash
# Run this from the source checkout. The live demo uses one private Rex session,
# with a deterministic peer and no credentials, ports or provider requests.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
df -h .
command -v rex >/dev/null || { echo "The full gate requires the local Rex CLI." >&2; exit 1; }
export REX_AGENTS_LIVE_DEMO=1
exec local-ci run --no-reuse --no-github
