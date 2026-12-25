# Issue verification

## Done

[Peer conversations](https://github.com/DiversioTeam/rex-agents/pull/31) merged in 9f05d92. Its final snapshot was `20261225T024517Z-72af735c`. See the [feature inventory](FEATURES.md) for the follow-up scenarios.

## Running

The [three passes](FINDINGS.md) cover #22, #25, #26, #27 and #32, including the spawn session selector in the comment on #27. Snapshot `20261225T051341Z-12059a46` passed before review. [PR #33](https://github.com/DiversioTeam/rex-agents/pull/33) records the hook fix, the stdin and queue fixes and the final checks.

## Next

After any change, run the [gate](gates.md), and verify the reviewed commit before merging. Keep the live and simulated results separate.

## Accounts (branch `accounts`, not pushed)

Read "Accounts, pass 1 to 3" in [findings](FINDINGS.md) first. Three review rounds on 2026-12-25, each by two model families, plus one tester and three first-time users in invented homes. Verdict: **not ready**. A second run started at 10:39 UTC on the same day after the owner sent the guide again: `cb95870` answers its first pass and was read by nobody else. The gate (`local-ci run --no-github`) passed on it. Next: a fourth round by two families on the head; a delivery test through `askPeer`; one try with real sign-ins on the owner's machine with their yes. Pushing this branch needs the owner's yes ([AGENTS.md](../../AGENTS.md)); the repository is public.

To try the commands without touching a real home, point `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` at an empty folder and unset `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR`. Leaving one out writes into the real one.

**A leak during testing, 2026-12-25.** A tester started with `rex-agents ask new:claude --headless --dangerous` printed its environment and with it real keys of this machine into its own transcript. The values were redacted in that file; rotation is the owner's decision. A headless peer gets the caller's whole environment apart from a few harness variables (`buildScrubbedHeadlessEnv`). Helpers are started with secret-named variables removed since then. Whether rex-agents itself should leave such variables out of every peer is a question for the owner.

