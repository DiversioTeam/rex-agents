# Issue verification

## Done

[Peer conversations](https://github.com/DiversioTeam/rex-agents/pull/31) merged in 9f05d92. Its final snapshot was `20261225T024517Z-72af735c`. See the [feature inventory](FEATURES.md) for the follow-up scenarios.

## Running

The [three passes](FINDINGS.md) cover #22, #25, #26, #27 and #32, including the spawn session selector in the comment on #27. Snapshot `20261225T051341Z-12059a46` passed before review. [PR #33](https://github.com/DiversioTeam/rex-agents/pull/33) records the hook fix, the stdin and queue fixes and the final checks.

## Next

After any change, run the [gate](gates.md), and verify the reviewed commit before merging. Keep the live and simulated results separate.

## Accounts (branch `accounts`, not pushed)

Read "Accounts" in [findings](FINDINGS.md) first: the six passes, "the rebuild", "Review of the rebuild" and the verdict. Head: `eed84bb`; the gate (`local-ci run --no-github`) passed on it, 159 tests.

- **The shape now:** one function, `decideLaunch` in `src/core/accounts.ts`, answers every new peer with not in use, proven, key, no name, as it is, or refused. Panes, peers without a pane, fan-outs and the `account` screen all ask it. Each pane keeps its own record of what it was started with (`AccountBinding` in `src/rex/state.ts`), checked before every prompt.
- **Verdict: not ready yet, and close.** The rebuild was read by two model families ("at launch, yes"). The two commits that answer them were read by one family and then by nobody.
- **Next three actions:** (1) two families read `eed84bb`; (2) the owner, or an agent with their yes, tries it once with real sign-ins and a real pane: name the usual accounts, add a second, start a peer on each, change a sign-in and see the prompt held back; (3) a test that changes the sign-in between the paste and Enter (A58).
- **Traps:** in a pane's command every option of `env` comes before the first assignment (A66). A test that looks for words in a command proves nothing: run the command. Never start a helper agent with the shell's secret-named variables (see below).
- Pushing this branch needs the owner's yes ([AGENTS.md](../../AGENTS.md)); the repository is public. The owner agreed on 2026-12-25 to the rebuild before any push or release.

To try the commands without touching a real home, point `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` at an empty folder and unset `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR`. Leaving one out writes into the real one.

**A leak during testing, 2026-12-25.** A tester started with `rex-agents ask new:claude --headless --dangerous` printed its environment and with it real keys of this machine into its own transcript. The values were redacted in that file; rotation is the owner's decision. A headless peer gets the caller's whole environment apart from a few harness variables (`buildScrubbedHeadlessEnv`). Helpers are started with secret-named variables removed since then. Whether rex-agents itself should leave such variables out of every peer is a question for the owner.

