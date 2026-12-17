# Release & Distribution Runbook

`@diversio/rex-agents` distributes every tagged release (`vX.Y.Z`) across three channels automatically from `.github/workflows/release.yml`:

1. **Public npm registry:** `@diversio/rex-agents` (`npm install -g @diversio/rex-agents`, `npx @diversio/rex-agents setup`).
2. **GitHub Releases (`scripts/install.sh`):** attaches `rex-agents_<version>.tar.gz` and `checksums.txt` for `curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh`.
3. **Public Homebrew tap (`DiversioTeam/homebrew-tap`):** generates and pushes `Formula/rex-agents.rb` so `brew tap DiversioTeam/tap && brew install rex-agents` installs the exact SHA-256-verified release archive.

## Pre-Release Checklist (Requires Owner Approval)

1. Move `## Unreleased` entries in `CHANGELOG.md` under `## X.Y.Z - YYYY-MM-DD` and bump `"version"` in `package.json`.
2. Run `local-ci run` on the release PR head and merge to `main` after review approval.
3. Confirm repository secrets are configured on `DiversioTeam/rex-agents`:
   - `DIVERSIO_TEAM_NPM_TOKEN` — npm Automation token for `@diversio` org on `registry.npmjs.org`.
   - `HOMEBREW_TAP_TOKEN` — fine-grained token with `contents: write` on `DiversioTeam/homebrew-tap` (if unset, the tap update step skips cleanly and logs instructions).
4. Push the annotated version tag from verified `main` (owner-authorized only):
   ```bash
   git tag -a v0.1.0 -m "Release v0.1.0"
   git push origin v0.1.0
   ```
