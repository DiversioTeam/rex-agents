#!/usr/bin/env bash
# Run from the tagged source root after the archive is published.
set -euo pipefail
tag=${1:?expected release tag}
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ ]] || exit 2
if [[ -z "${TAP_TOKEN:-}" ]]; then
  echo "::warning::Homebrew update skipped. See the release summary for manual publication."
  {
    echo "### Homebrew update skipped for $tag"
    echo 'Download the release assets and verify checksums.txt. From the tagged source run:'
    echo
    echo "    bash scripts/write-homebrew-formula.sh ${tag#v} release-dist ../homebrew-tap/Formula/rex-agents.rb"
    echo
    echo 'Open a tap PR, then refresh the tap and run brew audit --formula diversioteam/tap/rex-agents.'
  } >> "${GITHUB_STEP_SUMMARY:?}"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bash scripts/write-homebrew-formula.sh "${tag#v}" release-dist "$work/expected.rb"
# Keep credentials out of the clone URL and process arguments.
cat > "$work/askpass" <<'ASK'
#!/bin/sh
case "$1" in
  *Username*) echo x-access-token ;;
  *Password*) printf '%s\n' "$TAP_TOKEN" ;;
  *) exit 1 ;;
esac
ASK
chmod 700 "$work/askpass"
export GIT_ASKPASS="$work/askpass" GIT_TERMINAL_PROMPT=0
git clone --depth 1 https://github.com/DiversioTeam/homebrew-tap.git "$work/tap"
cd "$work/tap"
branch=$(git symbolic-ref HEAD)
formula=Formula/rex-agents.rb
mkdir -p Formula
cp "$work/expected.rb" "$formula"
git add "$formula"
if ! git diff --cached --quiet -- "$formula"; then
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -m "Update rex-agents to $tag"
  git push origin "HEAD:$branch"
fi
git fetch --depth 1 origin "$branch"
git show "FETCH_HEAD:$formula" > "$work/published.rb"
cmp "$work/expected.rb" "$work/published.rb"
echo "Verified Homebrew formula for $tag against the generated release URL and checksum." >> "${GITHUB_STEP_SUMMARY:?}"
