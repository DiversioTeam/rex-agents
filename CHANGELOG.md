# Changelog

All notable changes to `@diversio/rex-agents` are documented in this file.

## Unreleased

## 0.1.0 - 2026-12-17

### Added

- Cross-harness peer discovery (`rex-agents list`) across Rex sessions, tabs, and split panes with OSC 7501 status-tree evaluation, permission-posture classification, and same-repository default scoping.
- Zero-interruption structured transcript peeking (`rex-agents peek`) with secret redaction and nonce-tagged `<peer_agent_response trusted="false">` framing.
- Collision-free two-way peer messaging (`rex-agents ask`, `wait`, `result`) with 4-part sendable verification, human draft protection, atomic `wait-graph.json` deadlock cycle detection, `REX_AGENTS_DEPTH` anti-recursion guards, and resumable request ledgers.
- Ephemeral and persistent peer launching (`rex-agents spawn`, `ask new:<harness>`, `fanout`, `close`) supporting dedicated unfocused Rex tabs (`--focus=false`) and detached `--headless` execution with enforced `--read-only` CLI flags and 3-way pane leases.
- Built-in `HarnessAdapter` implementations for Claude Code (`claude`), Codex (`codex`), Antigravity CLI (`agy`), Pi (`pi`), OpenCode (`opencode`), and Aider (`aider`), plus zero-code declarative JSON adapter manifests (`~/.config/rex-agents/adapters/*.json`) and the `@diversio/rex-agents/sdk` conformance kit.
- Companion Pi extension (`@diversio/rex-agents/pi-extension`) registering interactive Pi session transcripts inside Rex without writing to `stdout`.
- Multi-channel installation and diagnostics (`rex-agents setup`, `status`, `doctor`, `remove`, `scripts/install.sh`, and Homebrew formula generator).
