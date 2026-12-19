# Release & Distribution Runbook

`@diversio/rex-agents` distributes tagged releases (`vX.Y.Z`) across three public channels via `.github/workflows/release.yml`:

1. **Public npm registry:** `@diversio/rex-agents` (`npm install -g @diversio/rex-agents`, `npx @diversio/rex-agents setup`) published with provenance via npm Trusted Publishing (OIDC).
2. **GitHub Releases (`scripts/install.sh`):** attaches `rex-agents_<version>.tar.gz` and `checksums.txt` for `curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh`.
3. **Public Homebrew tap (`DiversioTeam/homebrew-tap`):** generates `Formula/rex-agents.rb` via `scripts/write-homebrew-formula.sh` so `brew tap DiversioTeam/tap && brew install rex-agents` installs the SHA-256-verified release archive.

## Pre-Release Checklist (Requires Owner Approval)

1. Move `## Unreleased` entries in `CHANGELOG.md` under `## X.Y.Z - YYYY-MM-DD` and bump `"version"` in `package.json`.
2. Run the [quality gates](../quality/gates.md) on the release PR head, including the opt-in real pane check for delivery changes. Record the passing head SHA and tree. Publish the local-ci checks, obtain approval on that head, resolve all review threads and merge the release PR normally.
3. Obtain explicit owner approval for distribution before pushing the release tag. Fetch the merged branch and verify the PR merge commit, its tree and the package version. Run the following in Bash with `pr` set to the merged PR number and `verified_head` set to the full approved, tested SHA. Stop if any check fails.

   ```bash
   (
     set -euo pipefail
     git fetch origin main "refs/pull/$pr/head" --tags
     merge_sha=$(gh pr view "$pr" --json mergeCommit --jq '.mergeCommit.oid')
     test "$merge_sha" = "$(git rev-parse origin/main)"
     test "$verified_head" = "$(gh pr view "$pr" --json headRefOid --jq '.headRefOid')"
     test "$(git rev-parse "$merge_sha^{tree}")" = "$(git rev-parse "$verified_head^{tree}")"
     version=$(git show "$merge_sha:package.json" | jq -er .version)
     git show "$merge_sha:CHANGELOG.md" | grep -F "## $version - "
     git tag -a "v$version" "$merge_sha" -m "Release v$version"
     git push origin "refs/tags/v$version"
   )
   ```

4. Watch the Release workflow through completion. Verify the npm version and provenance, GitHub archive checksum, and the tap formula version and checksum. A successful job can skip the tap update if its token is absent. For an authorized manual update, generate the formula with `scripts/write-homebrew-formula.sh` using the published checksums.
   An owner can configure the optional `HOMEBREW_TAP_TOKEN` Actions secret with access limited to the tap. Never put its value into logs or Git URLs. For a skipped publication, use the tagged source and a clean tap checkout on a new branch. Set `tap_checkout` to that tap checkout. From the release tag checkout, download the archive and checksums, verify them, then generate the formula and open a tap PR.

   ```bash
   (
     set -euo pipefail
     version=$(jq -er .version package.json)
     assets=$(mktemp -d)
     trap 'rm -rf "$assets"' EXIT
     gh release download "v$version" --dir "$assets"
     (cd "$assets" && shasum -a 256 -c checksums.txt)
     bash scripts/write-homebrew-formula.sh "$version" "$assets" "$tap_checkout/Formula/rex-agents.rb"
     ruby -c "$tap_checkout/Formula/rex-agents.rb"
   )
   ```

5. After the tap update, refresh the installed tap and run `brew audit --formula diversioteam/tap/rex-agents` by name. To verify a Homebrew upgrade, refresh the tap, upgrade `diversioteam/tap/rex-agents`, and check `rex-agents --version`. Check for local edits to managed skills before running `rex-agents setup`. Verify `rex-agents doctor` and repeat the three-turn pane check using the installed launcher.

## Initial npm Bootstrap (First Public Release Only)

Because npm Trusted Publishing can only be linked after a package exists on `npmjs.com`:

1. Before tagging the first release, confirm that a stage-only npm publish credential is configured in the repository's Actions secrets (the bootstrap step fails fast if it is missing).
2. On the first release tag (before any non-placeholder version is live on npm), `release.yml` runs `npm stage publish` instead of publishing directly.
3. A package maintainer reviews and approves the staged version with 2FA on `npmjs.com` so the initial release becomes publicly installable.
4. Once the package page exists on `npmjs.com`, open its package access settings and add **Trusted Publishing** for GitHub Actions (`DiversioTeam/rex-agents`, workflow filename `release.yml`, allowing direct `npm publish`). All subsequent releases publish automatically via OIDC with provenance.

Complete the staged approval and Trusted Publishing setup before tagging another version. If two versions overlapped, review and approve the outstanding staged version and verify its registry state before retrying the workflow. Never move an existing release tag.
