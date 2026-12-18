# Changelog

All notable changes to `@diversio/rex-agents` are documented in this file.

## Unreleased

## 0.2.0 - 2026-12-18

### Added

- Opt-in `--dangerous` autonomous permission profile across `spawn`, `ask new:<harness>`, and `fanout` with per-harness `capabilities.dangerousMode` metadata surfaced in `rex-agents adapters` / `--json`.
- Future-proof dangerous-mode flag overrides via `REX_AGENTS_DANGEROUS_ARGS_<HARNESS>`, `~/.config/rex-agents/config.json` (group- or world-writable files are ignored), and `dangerousArgs` / `dangerousHeadlessArgs` in declarative adapter manifests.
- Explicit consent guidance in `skills/rex-agents/SKILL.md` instructing agents to confirm once with the user—showing exact harness flags—before launching parallel write-capable workers in `--dangerous` mode.
- Reload-safe `v2` Pi session-registry extension lifecycle and README terminal demo recordings.

### Fixed

- Enforced repository scope checks on headless launches (including non-Git parent directories and adapter-supplied `plan.cwd`) and atomic pre-flight validation on headless `fanout`.
- Handled headless `stdin` `EPIPE` errors without crashing sibling workers, sanitized/redacted error diagnostics for arbitrary thrown values, bound `enforced_by_lease` to live harness + PID + concrete process start signature, preserved `--` option boundaries and literal `$&`/`$$` prompts in declarative adapters, and switched Aider headless launches to `--no-restore-chat-history`.

## 0.1.0 - 2026-12-17

### Added

- Cross-harness peer discovery (`rex-agents list`) across Rex sessions, tabs, and split panes with OSC 7501 status-tree evaluation, permission-posture classification, and same-repository default scoping.
- Zero-interruption structured transcript peeking (`rex-agents peek`) with secret redaction and nonce-tagged `<peer_agent_response trusted="false">` framing.
- Collision-free two-way peer messaging (`rex-agents ask`, `wait`, `result`) with 4-part sendable verification, human draft protection, atomic `wait-graph.json` deadlock cycle detection, `REX_AGENTS_DEPTH` anti-recursion guards, and resumable request ledgers.
- Ephemeral and persistent peer launching (`rex-agents spawn`, `ask new:<harness>`, `fanout`, `close`) supporting dedicated unfocused Rex tabs (`--focus=false`) and detached `--headless` execution with enforced `--read-only` CLI flags and 3-way pane leases.
- Built-in `HarnessAdapter` implementations for Claude Code (`claude`), Codex (`codex`), Antigravity CLI (`agy`), Pi (`pi`), OpenCode (`opencode`), and Aider (`aider`), plus zero-code declarative JSON adapter manifests (`~/.config/rex-agents/adapters/*.json`) and the `@diversio/rex-agents/sdk` conformance kit.
- Companion Pi extension (`@diversio/rex-agents/pi-extension`) registering interactive Pi session transcripts inside Rex without writing to `stdout`.
- Multi-channel installation and diagnostics (`rex-agents setup`, `status`, `doctor`, `remove`, `scripts/install.sh`, and Homebrew formula generator).
