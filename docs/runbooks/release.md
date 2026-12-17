# Release & Distribution Runbook

`@diversio/rex-agents` distributes tagged releases (`vX.Y.Z`) across three public channels via `.github/workflows/release.yml`:

1. **Public npm registry:** `@diversio/rex-agents` (`npm install -g @diversio/rex-agents`, `npx @diversio/rex-agents setup`) published with provenance via npm Trusted Publishing (OIDC).
2. **GitHub Releases (`scripts/install.sh`):** attaches `rex-agents_<version>.tar.gz` and `checksums.txt` for `curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh`.
3. **Public Homebrew tap (`DiversioTeam/homebrew-tap`):** generates `Formula/rex-agents.rb` via `scripts/write-homebrew-formula.sh` so `brew tap DiversioTeam/tap && brew install rex-agents` installs the SHA-256-verified release archive.

## Pre-Release Checklist (Requires Owner Approval)

1. Move `## Unreleased` entries in `CHANGELOG.md` under `## X.Y.Z - YYYY-MM-DD` and bump `"version"` in `package.json`.
2. Verify all gates pass on the release PR head (`pnpm run check`, `node scripts/check-tarball.mjs`, `bash scripts/check-constraints.sh`, and `local-ci run`) and merge to `main`.
3. Obtain explicit repository owner approval before pushing the `v*` tag (pushing a tag triggers public distribution immediately):
   ```bash
   git tag -a v0.1.0 -m "Release v0.1.0"
   git push origin v0.1.0
   ```
4. If the Homebrew formula is updated manually instead of via CI automation, generate and commit `Formula/rex-agents.rb` in `DiversioTeam/homebrew-tap` using `scripts/write-homebrew-formula.sh`.

## Initial npm Bootstrap (First Public Release Only)

Because npm Trusted Publishing can only be linked after a package exists on `npmjs.com`:

1. Before tagging the first release, confirm that a stage-only npm publish credential is configured in the repository's Actions secrets (the bootstrap step fails fast if it is missing).
2. On the first release tag (before any non-placeholder version is live on npm), `release.yml` runs `npm stage publish` instead of publishing directly.
3. A package maintainer reviews and approves the staged version with 2FA on `npmjs.com` so the initial release becomes publicly installable.
4. Once the package page exists on `npmjs.com`, open its package access settings and add **Trusted Publishing** for GitHub Actions (`DiversioTeam/rex-agents`, workflow filename `release.yml`, allowing direct `npm publish`). All subsequent releases publish automatically via OIDC with provenance.
