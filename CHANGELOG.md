# Changelog

All notable changes to `@diversio/rex-agents` are documented in this file.

## Unreleased

## 0.7.1 - 2026-12-26

- Show the README's recordings again, from the start: four clips with real Claude Code and real Codex side by side in Rex panes, on an invented project. A person asks their agent to ask the agent next door; asks for a second opinion from two fresh agents; says an account is running out and the agent moves the conversation to the other one; and sees and switches accounts at a terminal. The eight older clips showed scripted commands and `jq` in a large font. `node scripts/demo/record.mjs CLIP` records one, and [the guide](docs/quality/gates.md#readme-recordings) says how a clip is made, what is checked and what is left out.

- The skill now says in its first lines that it is for accounts too (which account a session is on, starting on another, moving a conversation, a plan that is running out), so an agent loads it for those. An agent that is answering another agent's request does not move itself: it tells its caller. The four rules for reviews without a pane that the marketplace copy had are in the source now.
- Name the settings file that can't be read when a start on an account is refused for it: the account's own, the usual folder's, the project's or the machine's. Before, a torn file in a project was blamed on the account's settings.
- Keep every tool a person took away from a Claude pane away from its copy on the other account, not only the right to start subagents. A rule in brackets, such as `Bash(git push *)`, stays whole, also on a Mac, where the words of a running command arrive split at every space.
- Link nothing into an account's folders when `acct use` is refused for one of its harnesses. Before, the first harness was already linked when the second was refused.
- Settle Codex's answer about hooks where the usual folder is named two ways with different answers, and write the shared settings under a lock, so two accounts started in the same moment both keep their answer.
- Read who is signed in from inside a Claude folder that was named as a folder, also when it is the usual one, before answering Claude's question about copying a conversation.
- Take keys out of a pane's start by the environment the start was given, and ask Rex which pane this is when `account move --status` finds the shell's own name for it empty.
- Run the tests in the gate a second time as a fresh GitHub runner does: without Rex, with an empty home and a linked folder for temporary files.
- Ask and read a pane that was opened with `rex-agents` by its ID or its name where this machine hides the folder it works in, as Codex does on Linux. The lease it was opened with says which folder that is, and the program is checked again before a paste and before Enter. `--lease-id` is no longer needed for it here; another machine keeps its rule.
- Find Codex's conversation by the request that was just sent to it, where Codex names it nowhere else. `ask` reads the answer from the conversation and no longer from the screen, and `peek` works on such a pane once it has been asked.
- Say after `spawn` how to ask the new pane next, in words and as `askNext` in `--json`: by its name here, with `--allow-cross-repo` when it was opened for another repository, by its ID and lease on another machine.
- Look a folder on another machine up once for a whole `fanout`, and refuse a missing one once, before any pane opens.
- Start the wait for a new harness's editor again when the harness goes back to work before it has drawn it.
- Take Codex's last status row for the one from before only when what is gone from it is the shortcuts.
- Say "No such pane, or not yours" for a block ID on another machine that is made up or somebody else's, and suggest no wider scope for it.
- Say whether a harness is not installed on another machine or could not be looked for, and why.
- Say in `peek` that something is typed in a pane's editor and not sent, where there is no conversation yet, and report it as `unsentDraft`.
- Give the command that closes a pane a `fanout` left open because its question did not finish, in the error and as `closeCommand`.
- Give `peek` advice that works for `peek` when a pane's folder is hidden on another machine.
- Read Codex's conversation from the account's folder also in `wait`, for a pane that was started on a named account, where Linux hides what Codex was started with.
- Take the bare `>` between two paragraphs of a quote above Aider's named editor for history, not for something typed and not sent.
- Send what an agent wants done after it moved its own conversation (`account move --self NAME --then TEXT`) also when the text is longer than one row of Claude Code's box. It was typed into the new tab and left there unsent. It is sent only when the text, drawn as Claude Code wraps it, ends in exactly the rows the box shows with exactly as many above them as the box says. A draft with more rows than the box shows now counts as a draft.
- End Codex with `hosts --full` also when `hosts` is told to end in the moment it has started Codex to ask about the plan. It was left running then.

## 0.7.0 - 2026-12-26

- Read terminal styles written with colons as one group, so the last number of a colour is never taken for "faint", and make asking for a move of one's own pane one step when two ask at the same moment.
- Ask the program in the new tab of an `account move` once more what it runs before anything is handed over, and keep a Claude pane's ban on subagents on the copy.
- Tell agents in the bundled skill what to write when they move themselves: only what the conversation does not show. What they stopped and how to start it again, then the exact next action.
- Know which conversation a Claude tab runs from the note Claude keeps for each running program, where Claude tells the terminal nothing. Tabs a person started could not be moved, peeked at or asked without it.
- Answer Claude's question in the new tab of an `account move`, whether a conversation another account started may be copied to this one, and say so. Only that question, only in the tab the move opened, only for the account that was asked for. Any other question stops the move and is shown.
- Say Codex's answer about hooks again for an account's folder, so a Codex tab on an account no longer stops at "Hooks need review".
- Tell a suggestion that Claude or Codex draws faintly in its input box from something typed: a pane with a suggestion in it is quiet, and can be asked.
- Confirm a paste in a Codex session in which nothing was said yet (no rules, drifting dots), after a row that fills the box to its edge, and with the mark of more above right after the text. A question to a new Codex pane was withheld before.
- Move a Codex tab that was started without a conversation from inside it: `!rex-agents account move --self NAME`. Codex names the conversation to the commands it starts and to nobody else.
- Don't count what is typed to a harness's shell mode as something said to the agent, so a move asked for there is not called off by its own command.
- Add `rex-agents account`: name your sign-ins (for example company and personal), see which one Claude, Codex and Pi start on, and start a peer on another with `--account NAME` on `spawn`, `ask new:` and `fanout`. A folder where somebody else is signed in than the recorded account is refused, so work never lands on the wrong plan unnoticed. Nothing switches on its own.
- Show the account commands in the README with two recordings, made from invented accounts by `node scripts/record-demos.mjs --accounts`. `rex-agents account` no longer prints folders; `account list` and `--json` still do.
- Start peers on the account the caller's shell is on, in panes as well as headless, with the same sign-in check as `--account`. A pane no longer starts wherever the Rex server was started.
- Leave a key or token in the shell (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` and the like) out of a peer on a named account, say in `rex-agents account` when one is set, and take it out of the shell on `acct use`.
- Record a sign-in only with `account adopt`. Running `account add` again keeps what was recorded and the label it has. `account add NAME --usual` names only the harnesses somebody is signed in to.
- Hold a running peer to the folder and sign-in it was started with, checked again right before a prompt is pasted and before it is sent.
- Decide every new peer's account in one place, with one of six answers: not in use, proven, key, no name, as it is, or refused. A shell on a named account that is signed out or was never recorded is now refused; `--as-is` on `spawn`, `ask new:` and `fanout` starts it anyway and says that nothing was checked. `rex-agents account` shows the answer for the current shell.
- Hold a program that was restarted in an account's pane to that pane's record, tell a pane on the usual account whose home folder that is, and let `--as-is` decide before a key in the shell does.
- Keep what a pane's peer was started with in a record of its own, apart from its lease. A prompt is held back when the sign-in changed, however old the lease, and when that record can't be read.
- Read Codex's `auth_mode`, so a ChatGPT sign-in that also stores a key counts by its tokens, and count only a Claude sign-in in `.credentials.json`. Stop counting `OPENAI_API_KEY` as a key Codex uses.
- Refuse a launch from a folder without a name while the note says something about that harness that is not understood, say where in `account` and `account list`, and move nothing with `acct use` meanwhile. Refuse when two names lead to one folder, when a recorded account's folder now holds a key, and in a pane when only a key in the caller's shell would have excused it.
- Treat a sign-in or record that can't be read as "can't tell who", which refuses, never as "nobody is signed in". Keep a hand-written record that is not a provider's number untouched until `account adopt` replaces it, and refuse to change a note whose shape this version doesn't understand.
- Recognize an account's folder when it is reached through a link, name Claude's federation variables among what outranks a sign-in, refuse a second word after `account rm NAME`, and let `acct use` take its options in any order.
- Stop a launch when `accounts.json` is there and can't be understood. Keep what is not understood in it untouched when it is written, and never read a damaged folder entry as the usual folder.
- Check every harness's sign-in before a fanout starts anyone, and again before a prompt goes to a running peer on a named account.
- Keep help text and JSON from being run by `acct use`, refuse account options a command doesn't take, keep both changes when two account commands run at once, and write a linked `accounts.json` where it points.
- Share settings, skills, plugins and conversations between an account's own folder and the harness's usual folder. Each is a link, made by `account add` and topped up at every start; only names this version knows are linked. A sign-in, an MCP sign-in, a database or a cache stays the account's own, and Pi shares nothing. `account share NAME` says what is shared and links what is missing; a file of the account's own is never replaced.
- Copy Claude's MCP servers and trusted folders into a new account's folder once, because Claude keeps them with the sign-in. A server that carries anything of its own (`env`, `headers`, a key in its words) is left out and named.
- Hold a named launch back when the settings name another credential (`apiKeyHelper`, a key or base address in `env`, another Codex model provider or profile), also when those settings would only be linked in by that start.
- Add `account move TARGET NAME`: continue a running Claude or Codex conversation on another account. It opens a new tab, named for that account, that resumes a copy of the conversation, hands nothing over until that tab can be shown to hold it, and leaves the old pane open as the way back (`--close` closes one that `rex-agents` started, never a person's).
- Add `account move --self NAME [--then TEXT]`: an agent moves its own conversation once its pane rests, only to an account the person marked with `account takeover NAME on`. That word is asked for at a terminal and refused to a command without one. One move of a pane at a time, for the program and conversation it was asked for, and not again for six hours.
- Hold a prompt to a running peer back when its settings name another credential since it started, and refuse a launch whose settings are there and can't be read.
- Run the tests with a home of their own for accounts, so they never read the accounts of whoever runs them.
- Add `account options`: what can be used on this machine right now, read fresh at every call, with sign-ins that have no name yet.
- Give the MCP tools `ask_agent`, `spawn_agent` and `fanout_agents` the inputs `account` and `as_is`.
- Remove a pane's account record when the pane is closed. Read a forked Claude pane as its own conversation, not the one it was copied from.
- Tell agents in the bundled skill when to use `--account`, what to do when their account is running out, and that they never sign in, adopt or allow a take-over on their own.
- Read a peer's conversation from the folder that peer itself uses, also when the caller's shell is on another account (Linux; leased peers everywhere).

## 0.6.0 - 2026-12-25

### Added

- `rex-agents hosts` asks every machine Rex knows, at the same time, what it is for, what is free there and how many agents work or wait there. `rex-agents hosts NAME` looks closely at one: tools, sign-ins by name, what is left of each plan, whether both machines use the same login and whether this project is there. It changes nothing there, opens no window, and gives no machine new access. MCP clients get the same from `list_hosts` with `look` or `name`.
- `rex-agents hosts describe "TEXT"` says what a machine is for. The others show it.
- Help lists the names of your machines, from memory, and `rex-agents manual hosts` says how to work on another one.
- A misspelt `--host` name suggests the right one and lists the names there are.
- `spawn` and `ask new:` with `--host` find where the harness is installed on that machine. `REX_AGENTS_REMOTE_BIN_*` still decides when it is set.
- `--lease-id` also works with `--host`, for another question to a pane you opened on another machine.
- Show a safe session ID on headless ask and fanout failures when the provider supplies one.
- Accept the advertised `spawn -s ID` shortcut and reject it with a split.
- Add replayable terminal walkthroughs and a local Rex gate with six concurrent requests to one peer.
- Add `adapters --check FILE`, SDK `checkAdapterFile` and a working example with headless and live Rex tests. Support one-shot tools with `interactiveTui: false`. Reject unknown manifest fields, invalid flag arrays, name collisions and malformed JSON replies. Binary overrides require an absolute file path.
- Let an existing local peer consult another pane with an explicit depth budget and a parent request ID. Support process-pinned local asks when the operating system hides a leased process’s working directory.
- Collect request-marked advisory replies when no private transcript is mapped. Recognize OpenCode’s editor and collapsed paste, plus Aider’s repeated prompt and startup dialog. Refuse unknown editors.
- Add editor parsing and request correlation to the adapter SDK, model and effort options to JSON manifests, and reasoning effort to Aider. Preserve session IDs and secondary transcript paths across waits.

### Changed and fixed

- Give a new Codex on Linux its first question. Linux hides the folder Codex works in, so `spawn`, `ask new:codex` and `fanout` in panes opened it and then said "No peer agent matched", on the same machine and on another one.
- Deliver short questions to Codex. Drawn as text, they often couldn't be verified and Enter was withheld. Every request to Codex is now long enough for Codex to fold it into one item with its exact length. A line in the request says why.
- Verify that item also with a status line of several rows, and refuse text below it that wasn't there before.
- Recognise the empty editor of Codex 0.180, which moves dots around it. By chance a question failed with "Cannot verify a ready editor".
- Wait until a new agent has drawn its editor before asking. When the first question of `spawn` or `ask new:` fails, say that the pane is still open and how to close it.
- Read all panes of a session at once in every session, not only in the default one. On another machine with 23 panes that took 18 seconds before each question, and takes one now.
- Refuse a launch with a question from an agent that may not ask others before a pane opens. The pane stayed open.
- Follow a link in `--cwd` on another machine to the real folder, and refuse a missing folder before anything opens.
- Find the answer of Antigravity on another machine. It hides the end marker that was used.
- Say which agents `list` leaves out because their folder can't be seen, and why an ask to one is refused.
- Say how a program ended in words, not as `[object Object]`.
- Read the machine list of Rex 1.0, which wraps each entry. `hosts` showed every machine as "(unnamed)", and `list --host all` visited none of them.
- `list` no longer suggests options that were already given, and shows one readable line for a machine that doesn't answer.
- Reduce lock contention when several callers wait to ask the same pane. Only a locked queue check can grant permission to send.
- Report a headless delivery failure when a worker exits successfully with part of the prompt still queued.
- Honor `register-session -c DIR` when a harness hook specifies its working directory.
- Verify wide Codex paste chips with model footers such as `o3 default`.
- Separate leading Markdown quotes from named Aider editors while preserving ambiguous drafts.
- Match repeated @ prefixes consistently when a registered alias targets a leased sibling worktree.
- Require exact Pi control flags for scoped output. Exclude subagents once when explicit restrictions overlap.
- Reject blank launch options consistently and name the conflicting permissions in the error.
- Verify Homebrew updates on the same branch the tap clone selected, including taps whose default branch has changed.
- Restore the default depth of one for an empty `REX_AGENTS_MAX_DEPTH`. Explicit zero and invalid numeric limits remain errors.
- Keep nested consultations in the original recipient’s repository, including after a directory change.
- Keep approval and busy indicators visible to the OpenCode delivery check on tall terminals.
- Recover an earlier marked answer with `wait` even if a later turn is running or waiting for approval.
- Reject empty questions before starting a worker. Check linked adapter manifests by file identity and wrap terminal help at the available width.
- Exclude nested HERDR panes, check the foreground PID for marked screen replies and persist queue timeouts. Release the delivery queue if initial request storage fails.
- Group discovery reads through Rex Lua and wake waiting callers on native status events. Older Rex clients retain individual reads and polling.

### Upgrade notes

- The other machines need 0.6.0 too before `hosts` can say more about them than system, processor, memory, disk and graphics card.
- In `list --host all --json`, `hostErrors` quotes what Rex said, and `hostWarnings` is new. A machine that gives the ID of another is listed with a warning. It was left out before.
- Empty questions, unknown fields in adapter manifests and blank launch options are now refused before anything starts.

## 0.5.0 - 2026-12-19

### Added

- Read the offline guide with `rex-agents manual` or get examples and defaults with `rex-agents help ask` and `rex-agents fanout --help`.
- Set `--effort` independently of permissions on new Claude, Codex, Antigravity and Pi launches. Fanout checks every requested harness before starting workers.
- Use `--write-dir` on one local Pi launch to create or replace text files directly inside an existing output directory. The profile disables shell, unrestricted writes, editing, MCP and other extensions. It limits model tools and leaves Pi's own session storage available.

### Fixed

- Ask a registered alias in a sibling Git worktree while its original lease, process and directory still match.
- Distinguish an exact session awaiting its first turn from an unavailable transcript. Blocked startup dialogs now show a targeted cleanup command.
- Fail headless Antigravity requests on empty answers and preserve the session ID in JSON, including fanout results.
- Protect drafts in tall or scrolled Pi editors and ignore narrower lookalike borders inside pasted text.
- Report skipped Homebrew updates and verify the published formula after an automated update.

### Upgrade notes

- Unknown or misplaced CLI options now fail before dispatch. Use `--` before literal question text that starts with a dash.
- Interactive fanout warns before opening multiple write-capable peers. On stable OpenCode 1.4.0 and newer, explicit headless `--dangerous` mode now passes `--dangerously-skip-permissions` unless overridden. Check `rex-agents adapters --json` before opting in.

## 0.4.0 - 2026-12-19

### Fixed

- Restored pane delivery on Rex 1.0.1 for ask, spawn with a prompt, fanout and MCP. A single stdin paste is checked in the editor before Enter. Partial submissions report a possible draft and never replay automatically.
- Added a read-only pane delivery capability check to `doctor`, including `--host`.

### Breaking changes

- Direct callers of `RexClient.submitText` and `CliRexClient.submitText` must now await the call and supply a third argument with `sessionId` and an asynchronous `confirmPaste` check. Use `askPeer` for the built-in safety checks. Existing drafts block delivery even on leased panes. Neither `--force-send` nor `AskOptions.forceSend` overrides this protection.

## 0.3.1 - 2026-12-18

### Fixed

- Unwrapped leading `<pasted_content ...>` (Claude Code) and `<USER_REQUEST>` + optional slash-mode prefix (Antigravity CLI `--mode plan`) in `matchesPeerRequestTurn()` so completed turns settle immediately instead of polling until `--wait` timeout.
- Required startup OSC blocked/dialog indicators and shell-drop checks in `waitForOpenedPeerPane()` to persist across consecutive polls (and ignored `#!/bin/sh` wrapper shims during boot), eliminating false startup aborts on Antigravity's transient OAuth flash and pnpm-wrapped `pi` launches.
- Detected macOS `#!/bin/sh` pnpm-wrapped `pi` panes in `piAdapter.detectProcess()` via owner-matched Rex OSC 7501 (`app: "pi"`) and resume records (`program: "pi"`), and surfaced Pi `errorMessage` details in transcript failures.
- Passed `-c check_for_update_on_startup=false` on Codex interactive and headless launches and classified Codex's `Update available` modal as `dialog_blocked` (`update_modal`), preventing spawned Codex panes from hanging or self-updating on startup.
- Classified Antigravity's `"Do you trust the contents of this project?"` workspace prompt (`workspace_trust_dialog`) and Claude Code's onboarding/safety prompts as `dialog_blocked`, preventing selection cursors (`> Yes, ...`, `› 1. ...`, `❯ ✔ ...`) from being misclassified as ready input prompts.
- Surfaced Codex `event_msg` `task_complete.error` / `error` / `turn_aborted` failures (such as usage limits) in `codexAdapter.readTranscript()`, and aligned local `askPeer` OSC 7501 error detection with `isFreshOscError` plus a redacted screen diagnostic tail so fast turn failures settle immediately.
- Parallelized pane-mode `fanoutPeers` readiness waits and prompt deliveries after opening tiled panes, preserved failed boot `blockId` entries in `keptPanes`, added optional `onProgress` callbacks with live `stderr` updates in CLI `fanout`, and updated `SKILL.md` to recommend `--headless` for unattended one-shot `--read-only` fanouts.

## 0.3.0 - 2026-12-18

### Added

- Named pane aliases (`@mentions`): `rex-agents alias set|list|rm`, `rex-agents spawn --as <@alias>`, `@alias` and bare-alias target resolution across `peek`, `ask`, and `close`, private per-server `aliases.json` (`0600`) storage, and automatic alias cleanup when leased panes close.
- Optional zero-dependency stdio MCP server (`rex-agents mcp` and `rex-agents mcp --print-config`) exposing 11 typed tools (`list_agents`, `peek_agent`, `ask_agent`, `wait_request`, `get_result`, `fanout_agents`, `spawn_agent`, `close_agents`, `manage_alias`, `list_adapters`, `list_hosts`) over JSON-RPC 2.0 with shared safety guards and secret redaction.
- Cross-host Rex support (`rex-agents hosts`, `--host <label|address>`, and `rex-agents list --host all`) built on Rex's native `--server` flag: multi-host discovery with unreachable-host isolation and explicit `--cwd` / `--allow-cross-repo` remote scope enforcement, automatic remote screen-capture `peek`, remote `ask` with verified `screen_advisory` completion (including non-OSC adapters) and stored-host `wait` routing, direct `--shell=none` remote `spawn`/`fanout` requiring an absolute remote executable path (`REX_AGENTS_REMOTE_BIN_<ID>` or absolute `binaryNames[0]`), and owner-scoped remote `close`.

### Fixed

- Persisted `readOnlyMode` on `PeerRequestRecord` so `rex-agents wait` and `rex-agents result` return the exact original mode (`enforced_by_lease`, `advisory`, or `off`) rather than hardcoding `"advisory"`.
- Normalized `"bin.rex-agents"` in `package.json` to `"dist/src/cli.js"` to eliminate the npm publish normalization warning.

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
