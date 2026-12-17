# Quality Gates

## Required Commands

```bash
pnpm check
node scripts/check-tarball.mjs
bash scripts/check-constraints.sh
local-ci run --no-github
```

## Active Type & Security Gates

- **TypeScript (`tsc --noEmit`):** strict mode with `noUncheckedIndexedAccess`.
- **Tarball & Manifest Gate (`scripts/check-tarball.mjs`):** blocks lifecycle/install scripts, blocks runtime dependencies, and verifies exact file inclusion in `npm pack --dry-run`.
- **Portability & Rehearsal Gate (`scripts/check-constraints.sh`):** verifies `CLAUDE.md` pointer, `SKILL.md` <= 500 lines, zero hardcoded `/Users/` or `/home/` paths in `src/`, `skills/`, or `scripts/`, offline `scripts/install.sh` installation rehearsal, and Ruby syntax check (`ruby -c`) on generated `Formula/rex-agents.rb`.
- **Shell & Workflow Security:** `sh -n scripts/install.sh`, `shellcheck scripts/*.sh`, `pinact run --check`, and `zizmor --persona regular .github/workflows`.

## Common Failures

- Adding `prepublishOnly` or `prepare` to `package.json` -> blocked by `scripts/check-tarball.mjs`; keep build steps explicit in `.local-ci.toml` and `.github/workflows/`.
- Unpinned GitHub Action tag (e.g. `actions/checkout@v4`) -> blocked by `pinact run --check` and `.github/workflows/workflow-security.yml`; pin full 40-char commit SHAs.
- Writing machine-specific paths in examples or tests under `src/` or `skills/` -> blocked by `scripts/check-constraints.sh`; use `os.homedir()`, `$HOME`, or `mkdtempSync(tmpdir())`.
