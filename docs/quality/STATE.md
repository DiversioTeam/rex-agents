# Issue verification

## Now (2026-12-26)

- **Released:** 0.7.0 with accounts (names for sign-ins, sharing, the move, the self-move). npm, GitHub and the Homebrew tap have it.
- **Merged after it:** #42 (the ten faults listed in #40), #43 (#37), #45 (#34, #44).
- **Open:** #46, a long `--then` text that was left unsent in Claude Code's box, and the pull request with the new [README recordings](gates.md#readme-recordings), which needs #46 for its `move` clip.
- **Next:** merge both, then release 0.7.1 by [the runbook](../runbooks/release.md). The tap is updated by hand: the release workflow has no token for it.
- **Left in #40:** three ideas, not faults (what is left of each plan in `account options`, a check at the end of a turn, an order of accounts per project), and `HOSTS-19`, which failed once more on Ubuntu with Node 22 on 2026-12-26 and passed on a rerun.

The sections below are the record of how each piece of work went. The one on accounts was written before 0.7.0 was released.

## Done

[Peer conversations](https://github.com/DiversioTeam/rex-agents/pull/31) merged in 9f05d92. Its final snapshot was `20261225T024517Z-72af735c`. See the [feature inventory](FEATURES.md) for the follow-up scenarios.

## Running

The [three passes](FINDINGS.md) cover #22, #25, #26, #27 and #32, including the spawn session selector in the comment on #27. Snapshot `20261225T051341Z-12059a46` passed before review. [PR #33](https://github.com/DiversioTeam/rex-agents/pull/33) records the hook fix, the stdin and queue fixes and the final checks.

## Next

After any change, run the [gate](gates.md), and verify the reviewed commit before merging. Keep the live and simulated results separate.

## Accounts (released in 0.7.0)

Read "Accounts" and "Sharing, the move and the self-move" in [findings](FINDINGS.md) first. On 2026-12-26 the head is the commit the merge of the released 0.6.0 into this branch; 375 tests pass, also without Rex on the path and with temporary folders reached through a link. This work is the release after 0.6.0 (2 skipped as on main). Run the gate (`local-ci run --no-github`) before anything else.

**Goal (owner, 2026-12-25):** every account shares settings, skills and conversations; a running session can move to another account; every harness on the machine knows which accounts and harnesses exist and can move itself before it runs dry; the list is found again at every use. No release until all of it is built, broken on purpose by several agents (Astra and Carbon at their highest effort, "no compromises on any harness"), reviewed and approved.

**Built:** sharing (`src/core/sharing.ts`, `account share`), the move (`src/core/move.ts`, `account move TARGET NAME [--close]`), the self-move (`account move --self NAME [--then TEXT]`, one request, one waiter), the person's word (`account takeover NAME on|off`, on only at a terminal), the live list (`account options [--json]`), MCP inputs `account` and `as_is`, the skill section "When your account is running out". README and CHANGELOG say all of it.

**Reviewed and broken:** design by three models apart and together. Code five times by Astra at extra high and four times by Carbon at high (Carbon has no extra high); every time the answer was "would not merge", with 23, 40, 20, 12 and 12 findings. Three testers (Astra, Carbon, Claude) used a copy in invented homes, 2,350 commands. Rows S, T, U, V, W, X, Y, Z and AA in the findings are what was fixed, each with a test. 230 fixes were broken on purpose, one at a time: 220 were caught by a test at once, five after their tests were tightened, and behind each of the other five stands a second check. The fixes in rows Z have been read by nobody but their author.

**Tried for real on a Linux server:** peers without a pane; a Claude pane held back by a changed record; Claude and Codex panes started as a fork; a Claude conversation made on one Max account continued on another (2026-12-26, after the machine's Claude sign-in changed). The live list noticed that change by itself. On 2026-12-26, between the owner's personal and company sign-ins (copies of two sign-ins that were there, in a configuration of its own, removed afterwards): `account move` of a Claude tab and of a Codex tab, and a Claude tab and a Codex tab that moved themselves from their shell mode. All four went through after the fixes in rows Z, and each copy answered with what it was told before the move.

**Not tried:** anything on macOS or Windows; an agent that decides by itself to move when its own plan runs out (an agent asked by a peer said no, as the machine's rules tell it); the fixes in rows Z have been read by nobody but their author.

**Next actions:** (1) read the testers' and a third review's findings on `6d6e916`, fix, gate; (2) the owner signs in to a second account in `rex-agents account add NAME`'s folder, then one real move and one real self-move each for Claude and Codex; (3) a README recording of a real move, once two real sign-ins are there (sharing and the take-over refusal are recorded); (4) FEATURES rows; (5) the owner's yes to push, PR, little-person; (6) only then a release, the marketplace skill and the dotfiles guide entry.

**The real machine's note is stale:** `~/.config/rex-agents/accounts.json` names the usual Claude folder "company", and since 2026-12-25 23:56 UTC another account is signed in there. The branch build refuses Claude peers from that shell until the owner runs `account adopt` or renames; the released 0.5.0 does not read the note.

**Traps:** in a pane's command every option of `env` comes before the first assignment. A test that looks for words in a command proves nothing: run it. Never start a helper agent with the shell's secrets: use a wrapper that unsets them, and say "never print the environment" in every brief. Codex refuses a scratch folder that is not a repository, and refuses a tester's brief that says "attack" or "hostile": say "edge cases". Carbon has no extra high (`--effort xhigh` conflicts). Test stand-in programs need `unref()`. Run tests through `pnpm run test:run` or any single file: each loads `tests/support/own-home.ts` first. Background helpers die with the login session: start them with the harness's own background runner and check that they are still there.

- Pushing this branch needs the owner's yes ([AGENTS.md](../../AGENTS.md)); the repository is public.

To try the commands without touching a real home, point `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` at an empty folder and unset `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR`. Leaving one out writes into the real one.

**A leak during testing, 2026-12-25.** A tester started with `rex-agents ask new:claude --headless --dangerous` printed its environment and with it real keys of this machine into its own transcript. The values were redacted in that file; rotation is the owner's decision. A headless peer gets the caller's whole environment apart from a few harness variables (`buildScrubbedHeadlessEnv`). Helpers are started with secret-named variables removed since then. Whether rex-agents itself should leave such variables out of every peer is a question for the owner.

