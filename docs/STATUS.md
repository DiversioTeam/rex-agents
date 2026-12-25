# Rex Agents status

## Built and tested

- The official Homebrew upgrade from 0.3.1 to [0.4.0](https://github.com/DiversioTeam/rex-agents/releases/tag/v0.4.0) passed on macOS with Rex 1.0.1, API revision 31. Both managed skills matched the new package after setup. Local and host-targeted doctor checks passed, as did brew test. The installed launcher completed the twelve requests below and closed its test panes.

- Claude Code 2.1.353, Codex 0.179.0, Antigravity CLI 1.6.1 and Pi 1.10.0 on Rex 1.0.1. Each answered a multiline request by alias and a long Unicode follow-up by block through the local host endpoint, followed by a short question. Each prompt appeared in one matching user turn.
- Live four-way fanout, fresh-pane ask, MCP ask and fanout. Injected failures on live panes confirmed that a failed Enter or an intervening edit leaves an inspectable draft.
- Rex 1.0.1 discovery, startup, targeted lease cleanup and trust-dialog refusal.
- CLI argument and stdin regression against an executable fixture. See [findings](quality/FINDINGS.md) for the original failure.

### Additional checks on development builds

- CLI help and the offline manual run without a Rex connection. A high-effort, read-only headless fanout returned the expected answer from Claude, Codex, Pi and Antigravity.
- Two simultaneous local Pi jobs wrote to separate output directories. A scoped Pi pane wrote an allowed file and refused a parent path and an outside symlink. Its shell tool was unavailable.
- In a real sibling worktree a leased Pi alias went from zero turns to two after a request. The Antigravity trust dialog showed the targeted close command and stayed unconfirmed.
- OpenCode 1.3.9 and 1.4.0 were checked with isolated version and help probes. No permission-bypassing job was run.

### Peer conversations on the development branch

- Claude Code, Codex and Antigravity answered six ordered consultations in real Rex panes. Each sender executed a child request and returned its ID. A caller inside an isolated HERDR terminal also completed two requests to the local example peer using explicit configuration paths. That caller appears as `cli`.
- The shipped source example runs headless and as a persistent terminal peer. A real Rex server handled six simultaneous requests to this deterministic peer. This exercises delivery and correlation independently of a provider.
- The CLI and SDK validated manifests, including a missing binary, permissions, duplicate names and malformed JSON output. The live example uses the built CLI. See [the gate](quality/gates.md).

## Not built

- Directory-scoped writes on remote hosts or harnesses other than local Pi.
- General filesystem isolation for the harness itself. The Pi profile limits model tools and allows ordinary harness state.

- Addressing a particular inner terminal through a HERDR, tmux, screen or Zellij outer pane. Use a direct Rex block for the receiver.

## Built but not verified for real

- The additional cases for #22, #25, #26, #27 and #32 are under review. Release rehearsals use isolated Git remotes. No package, tap or tag will be published by these checks.

- All 36 ordered built-in combinations passed simulated routing and out-of-order reply tests. The full matrix has not run against authenticated providers. The latest Pi, OpenCode and Aider terminal exercises used a local stand-in for the provider.
- Cross-machine delivery and arbitrary third-party adapter editors.
- Empty Antigravity response handling and Pi reload ordering use controlled fixtures.
- Permission bypass across every supported version and destructive setup on a real user configuration remain unverified.
