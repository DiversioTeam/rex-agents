# Issue verification

## Done

[Peer conversations](https://github.com/DiversioTeam/rex-agents/pull/31) merged in 9f05d92. Its final snapshot was `20261225T024517Z-72af735c`. See the [feature inventory](FEATURES.md) for the follow-up scenarios.

## Running

The [three passes](FINDINGS.md) cover #22, #25, #26, #27 and #32, including the spawn session selector in the comment on #27. Snapshot `20261225T051341Z-12059a46` passed before review. [PR #33](https://github.com/DiversioTeam/rex-agents/pull/33) records the hook fix, the stdin and queue fixes and the final checks.

## Next

After any change, run the [gate](gates.md), and verify the reviewed commit before merging. Keep the live and simulated results separate.

## Accounts (branch `accounts`, not pushed)

Read "Accounts" in [findings](FINDINGS.md) first. Head after 2026-12-25 evening: `f9c542c`, 188 tests pass (2 skipped as on main). The gate has not run on it yet.

**Goal (owner, 2026-12-25):** every account shares settings, skills and conversations; a running session can move to another account; every harness on the machine knows which accounts and harnesses exist and can move itself before it runs dry; the list is found again at every use. No release until all of it is built, broken on purpose by several agents, reviewed and approved.

**Built and tested (fake Rex, invented homes, each rule broken on purpose and caught):**
- `a16196d` sharing: `src/core/sharing.ts`. Links by a list of known names, made at `account add`, topped up at every start. Own: sign-in, MCP sign-ins, databases, caches, all of Pi. `account share NAME`. Claude's `.claude.json` is seeded once (servers without keys, trust answers). Settings that name another credential hold a named launch back. MCP tools take `account` and `as_is`. Closing a pane removes its account record.
- `f9c542c` move: `src/core/move.ts`. `account move TARGET NAME` opens a new tab that resumes a fork, touches nothing else until it is up, looks at the old pane once more, then moves aliases. A person's pane is never closed.

**Tried for real on xonix (company sign-in only):** peers without a pane on Codex and Claude; a Claude pane, prompt, changed record holds the prompt back; a Claude pane started as a fork remembers the conversation and leaves the original file unchanged.

**Not tried, needs a second real sign-in:** whether a conversation started on one account continues on another (Claude thinking signatures, Codex encrypted reasoning: two of three reviewers expect Codex to fail); whether Codex finds a conversation through a shared `sessions` folder while its databases are its own.

**Design decisions, from three models apart and then together (2026-12-25):** known-names list, never "all but"; databases never split from their `-wal`; `.claude.json` seeded, never merged at launch; new tab first, always fork; no typing into a person's pane. Split votes I decided: trust answers are copied, allowed tools are not; plugins are shared (settings name them); Pi shares nothing; Codex's `session_index.jsonl` stays own until tried.

**Next actions:** (1) a session moving itself: a detached waiter, `--then PROMPT` for the new tab; (2) one live answer for agents (`account options --json`): which accounts are proven, share conversations, may take over without asking; find sign-ins nobody named; (3) the skill text: when and how an agent moves itself or hands over to another harness; (4) README, CHANGELOG, FEATURES rows, recordings; (5) the gate; (6) testers from three model families try to break it; (7) the owner signs in to a second account for the real cross-account try.

**Found on the way, not accounts:** Codex 0.179 in a pane: the paste could not be verified in its composer, so Enter was withheld (released behaviour, check on main). A Codex pane in an untrusted folder stops at its trust question.

**Traps:** in a pane's command every option of `env` comes before the first assignment. A test that looks for words in a command proves nothing: run it. Never start a helper agent with the shell's secrets: use a wrapper that unsets them, and say "never print the environment" in every brief. Codex refuses a scratch folder that is not a repository. Test stand-in programs need `unref()` or the test file lingers.

- Pushing this branch needs the owner's yes ([AGENTS.md](../../AGENTS.md)); the repository is public.

To try the commands without touching a real home, point `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_STATE_HOME` at an empty folder and unset `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR`. Leaving one out writes into the real one.

**A leak during testing, 2026-12-25.** A tester started with `rex-agents ask new:claude --headless --dangerous` printed its environment and with it real keys of this machine into its own transcript. The values were redacted in that file; rotation is the owner's decision. A headless peer gets the caller's whole environment apart from a few harness variables (`buildScrubbedHeadlessEnv`). Helpers are started with secret-named variables removed since then. Whether rex-agents itself should leave such variables out of every peer is a question for the owner.

