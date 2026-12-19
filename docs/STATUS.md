# Pane delivery status

## Built and tested

- The official Homebrew upgrade from 0.3.1 to [0.4.0](https://github.com/DiversioTeam/rex-agents/releases/tag/v0.4.0) passed on macOS with Rex 1.0.1, API revision 31. Both managed skills matched the new package after setup. Local and host-targeted doctor checks passed, as did brew test. The installed launcher completed the twelve requests below and closed its test panes.

- Claude Code 2.1.353, Codex 0.179.0, Antigravity CLI 1.6.1 and Pi 1.10.0 on Rex 1.0.1. Each answered a multiline request by alias and a long Unicode follow-up by block through the local host endpoint, followed by a short question. Each prompt appeared in one matching user turn.
- Live four-way fanout, fresh-pane ask, MCP ask and fanout. Injected failures on live panes confirmed that a failed Enter or an intervening edit leaves an inspectable draft.
- Rex 1.0.1 discovery, startup, targeted lease cleanup and trust-dialog refusal.
- CLI argument and stdin regression against an executable fixture. See [findings](quality/FINDINGS.md) for the original failure.

## Built and tested on the development branch

- CLI help and the offline manual run without a Rex connection. A high-effort, read-only headless fanout returned the expected answer from Claude, Codex, Pi and Antigravity.
- Two simultaneous local Pi jobs wrote to separate output directories. A scoped Pi pane wrote an allowed file and refused a parent path and an outside symlink. Its shell tool was unavailable.
- In a real sibling worktree a leased Pi alias went from zero turns to two after a request. The Antigravity trust dialog showed the targeted close command and stayed unconfirmed.
- OpenCode 1.3.9 and 1.4.0 were checked with isolated version and help probes. No permission-bypassing job was run.

## Not built

- Directory-scoped writes on remote hosts or harnesses other than local Pi.
- General filesystem isolation for the harness itself. The Pi profile limits model tools and allows ordinary harness state.

## Built but not verified for real

- Cross-machine delivery, OpenCode and Aider pane conversations, and third-party adapter editors.
- Empty Antigravity response handling and Pi reload ordering use controlled fixtures.
- Dangerous launches and destructive setup operations were excluded from live testing.
