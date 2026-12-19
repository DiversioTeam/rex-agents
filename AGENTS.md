# AGENTS.md

## What This Repo Is

`@diversio/rex-agents` — zero-runtime-dependency TypeScript CLI (`rex-agents`), programmatic SDK (`@diversio/rex-agents/sdk`), Pi session-registry extension (`@diversio/rex-agents/pi-extension`), and universal agent skill (`skills/rex-agents/`) enabling coding harnesses (`claude`, `codex`, `agy`, `pi`, `opencode`, `aider`, and declarative custom adapters) to discover, peek, interview, spawn, fan out across, and close peer agent panes inside Rex.

## Commands

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm check                          # TypeScript typecheck + build + Node test suite
node scripts/check-tarball.mjs      # Verifies zero lifecycle scripts, zero runtime deps, clean npm tarball
bash scripts/check-constraints.sh   # Verifies pointers, skill budget, zero hardcoded paths, offline install.sh + Homebrew rehearsal
local-ci run --no-github            # Full local verification gate across isolated snapshot
```

## Non-Negotiable Rules & Gotchas

- **Zero runtime dependencies & zero lifecycle scripts:** Keep `dependencies` empty and omit `preinstall`/`postinstall`/`prepare`/`prepublishOnly` in `package.json` (`scripts/check-tarball.mjs` enforces both). Use `pnpm` (`pnpm-lock.yaml`), not `npm`, for repo development.
- **No prompts, secrets, or shell aliases in pane launches:** Launch interactive panes via `rex ... --shell=none -- <abs-binary>` (`src/rex/client.ts`) so shell aliases (e.g. `alias pi='pnpm install'`) never hijack launches, and deliver one `block.event` paste as JSON on stdin (`rex api call block.event -`) after positive readiness. Verify the editor and recheck safety before a targeted `rex send-key` Enter. Keep prompts out of `ps` and saved Rex resume records.
- **Honest adapter capability levels:** Set `enforcesReadOnlyFlags: true` or `sameCwdDisambiguation: "exact"` in `src/adapters/*.ts` only when backed by real CLI flags or PID/UUID-anchored session resolution—never guess transcripts by `cwd + newest mtime`.
- **Keep Pi stdout clean:** Pi `1.7+` (`@earendil-works/pi-tui`) emits OSC 7501/7577 natively. `src/pi-extension/index.ts` writes only to `${XDG_STATE_HOME:-~/.local/state}/rex-agents/registry/` in interactive TUI mode and never writes to `stdout` (preserving `pi --mode rpc|json`).
- **Portability & synthetic fixtures:** Never put machine-specific paths (`/Users/...`), customer names, or real session logs in `src/`, `skills/`, `scripts/`, or `tests/`. Update `CHANGELOG.md` under `## Unreleased` when changing `src/` or `skills/`.

## Using `rex-agents` Inside Rex (Quick Agent Trigger Map)

| Goal | Command |
| --- | --- |
| Discover live peers in current repo | `rex-agents list --json` (`--allow-cross-repo` for other repos) |
| Read peer turns without interrupting TUI | `rex-agents peek block:<uuid> --turns 6 [--search "<regex>"]` |
| Ask an existing peer or ephemeral peer | `rex-agents ask block:<uuid> "<prompt>" --read-only` or `rex-agents ask new:codex "<prompt>" --read-only` |
| Parallel multi-harness review | `rex-agents fanout --harnesses claude,codex,agy --read-only "<prompt>"` |
| Delegate slow calls to your own subagent | Wrap `ask`/`fanout` in native subagent (`Agent`, `invoke_subagent` with `TypeName: "self"`, or `pi-subagents`) |
| Clean up spawned panes | `rex-agents close <block_id>` or `rex-agents close --mine` (never raw `rex block close`) |

## Task Routes

- [docs/architecture/overview.md](docs/architecture/overview.md) — state store, 4-part sendable barrier, wait-graph cycle detection, and adapter data flows.
- [docs/quality/gates.md](docs/quality/gates.md) — `.local-ci.toml` steps, tarball/constraint checks, and workflow security (`pinact` + `zizmor`).
- [docs/runbooks/release.md](docs/runbooks/release.md) — publishing to public npm, GitHub Releases (`install.sh`), and `DiversioTeam/homebrew-tap`.
- [CONTRIBUTING.md](CONTRIBUTING.md) — adding declarative JSON adapters or built-in TypeScript `HarnessAdapter`s.

## Completion & Permissions

- Local `pnpm check`, `node scripts/check-tarball.mjs`, `bash scripts/check-constraints.sh`, and `local-ci run --no-github` use isolated temp fixtures and are safe to run without asking.
- Require explicit owner approval before pushing branches/tags, publishing to npm, creating GitHub Releases, or updating `DiversioTeam/homebrew-tap`. No AI attribution in commits, PRs, or release notes.
