# Changelog

All notable changes to `@diversio/rex-agents` are documented in this file.

## Unreleased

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
