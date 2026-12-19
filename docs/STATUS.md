# Pane delivery status

## Built and tested

- The official Homebrew upgrade from 0.3.1 to [0.4.0](https://github.com/DiversioTeam/rex-agents/releases/tag/v0.4.0) passed on macOS with Rex 1.0.1, API revision 31. Both managed skills matched the new package after setup. Local and host-targeted doctor checks passed, as did brew test. The installed launcher completed the twelve requests below and closed its test panes.

- Claude Code 2.1.353, Codex 0.179.0, Antigravity CLI 1.6.1 and Pi 1.10.0 on Rex 1.0.1. Each answered a multiline request by alias and a long Unicode follow-up by block through the local host endpoint, followed by a short question. Each prompt appeared in one matching user turn.
- Live four-way fanout, fresh-pane ask, MCP ask and fanout. Injected failures on live panes confirmed that a failed Enter or an intervening edit leaves an inspectable draft.
- Rex 1.0.1 discovery, startup, targeted lease cleanup and trust-dialog refusal.
- CLI argument and stdin regression against an executable fixture. See [findings](quality/FINDINGS.md) for the original failure.

## Not built

- The built-in manual and complete command help (#7), effort selection (#8) and directory-confined unattended writes (#9).
- Follow-up changes to worktree aliases (#10), empty headless results (#11), first-turn peek (#12) and dialog recovery guidance (#13).

## Built but not verified for real

- Cross-machine delivery, OpenCode, Aider and third-party adapter editors.
- Write-capable permission profiles and destructive setup operations are outside the live delivery pass.
