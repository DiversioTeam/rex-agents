# Release & Distribution Runbook

`@diversio/rex-agents` distributes tagged releases (`vX.Y.Z`) across three public channels via `.github/workflows/release.yml`:

1. **Public npm registry:** `@diversio/rex-agents` (`npm install -g @diversio/rex-agents`, `npx @diversio/rex-agents setup`) published with provenance via npm Trusted Publishing (OIDC).
2. **GitHub Releases (`scripts/install.sh`):** attaches `rex-agents_<version>.tar.gz` and `checksums.txt` for `curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh`.
3. **Public Homebrew tap (`DiversioTeam/homebrew-tap`):** generates `Formula/rex-agents.rb` via `scripts/write-homebrew-formula.sh` so `brew tap DiversioTeam/tap && brew install rex-agents` installs the SHA-256-verified release archive.

## Pre-Release Checklist (Maintainers)

1. Move `## Unreleased` entries in `CHANGELOG.md` under `## X.Y.Z - YYYY-MM-DD` and bump `"version"` in `package.json`.
2. Verify all gates pass on the release PR head (`pnpm run check`, `node scripts/check-tarball.mjs`, `bash scripts/check-constraints.sh`, and `local-ci run`) and merge to `main`.
3. Push the annotated version tag from verified `main`:
   ```bash
   git tag -a v0.1.0 -m "Release v0.1.0"
   git push origin v0.1.0
   ```
4. If the Homebrew formula is updated manually instead of via CI automation, generate and commit `Formula/rex-agents.rb` in `DiversioTeam/homebrew-tap` using `scripts/write-homebrew-formula.sh`.
