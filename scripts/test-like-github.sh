#!/usr/bin/env bash
# Runs the built tests the way a fresh GitHub runner does: no Rex to be found, an empty home folder, and a folder
# for temporary files that is reached through a link (as on macOS). Two faults showed only there, after a push.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/real" "$work/home" "$work/path"
ln -s "$work/real" "$work/tmp"

# The same programs as now, without Rex: a folder on the path that holds `rex` is stood in for by links to
# everything else in it.
path=""
count=0
IFS=: read -ra folders <<< "$PATH"
for folder in "${folders[@]}"; do
  [ -n "$folder" ] || continue
  if [ -e "$folder/rex" ]; then
    count=$((count + 1))
    shadow="$work/path/$count"
    mkdir "$shadow"
    for entry in "$folder"/*; do
      [ "$(basename "$entry")" = rex ] || ln -s "$entry" "$shadow/" 2>/dev/null || true
    done
    folder="$shadow"
  fi
  path="${path:+$path:}$folder"
done

# Rex in a place this tool looks in whatever the path says can't be hidden. Then that half is said to be missing.
for fixed in /Applications/Rex.app/Contents/MacOS/rex /opt/homebrew/bin/rex /usr/local/bin/rex /usr/bin/rex; do
  if [ -x "$fixed" ]; then
    echo "test-like-github: Rex is installed at $fixed, which can't be hidden. The tests run with a linked temporary folder only." >&2
  fi
done

node_bin=$(command -v node)
env -u REX_CLI_PATH -u REX_BIN_DIR -u REX_BLOCK -u REX_WINDOW -u REX_SESSION \
  HOME="$work/home" TMPDIR="$work/tmp" PATH="$path" \
  "$node_bin" --import ./dist/tests/support/own-home.js --test dist/tests/*.test.js
