<p align="center">
  <img src="./docs/assets/rex-agents-logo.png" alt="rex-agents logo" width="180" />
</p>

# rex-agents

**Let AI coding agents running inside [Rex](https://www.superlogical.com/rex) discover, read, interview, spawn, and fan out across each other — out of the box.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[See It in Action](#see-it-in-action) · [Agent Setup](#let-your-agent-set-it-up) · [Install](#install) · [How It Triggers](#how-it-gets-triggered) · [Progressive Examples](#progressive-examples-in-rex) · [Harnesses](#supported-harnesses) · [CLI Reference](#command-reference) · [Security](#security-and-safety) · [Contributing](./CONTRIBUTING.md) · [Agent Guide](./AGENTS.md)

> For agent-oriented repository commands, invariants, and task routes, see [AGENTS.md](./AGENTS.md).

<p align="center">
  <img src="./docs/assets/rex-agents-overview.svg" alt="rex-agents coordinates Claude Code, Codex, Antigravity CLI, Pi, OpenCode, and Aider across Rex tabs and split panes." width="960" />
</p>

## Why `rex-agents`?

Engineers using **Rex** frequently run **Claude Code**, **Codex**, **Antigravity CLI (`agy`)**, **Pi**, **OpenCode**, or **Aider** side by side across tabs and split panes. Rex's built-in `rex skill setup` teaches agents raw terminal mechanics (`rex window new`, `rex split`, `rex send`, `rex capture`), **not** cross-agent coordination.

Without a coordination layer, asking one session to consult another means manually copying pane IDs, session UUIDs, and transcript file paths — or risking mid-turn keystroke collisions, clobbered human drafts, and accidentally closed tabs.

`@diversio/rex-agents` adds a zero-daemon, zero-runtime-dependency coordination CLI, adapter SDK, and universal agent skill:

- **Instant peer discovery (`list` & `hosts`):** Identifies every live coding harness across local or remote Rex hosts (`--host <label|all>`), its OSC 7501 state (`idle` / `done` / `working` / `blocked`), permission posture, working directory, `@aliases`, and exact on-disk transcript.
- **Named `@alias` mentions (`alias` & `spawn --as`):** Bind friendly names like `@reviewer`, `@backend`, or `@qa` to any pane (`rex-agents spawn claude --as @reviewer` or `rex-agents alias set @backend block:<uuid>`), address them naturally across `peek`, `ask`, and `close`, and let leased aliases clean up automatically on close.
- **Zero-interruption context reads (`peek`):** Reads recent user/assistant turns directly from a peer's structured session log without touching its TUI (with automatic remote capture fallback over `--host`).
- **Collision-free two-way messaging (`ask` / `wait` / `result`):** Enforces a 4-part sendable predicate (live foreground PID check, OSC 7501 status tree, dialog detection, and human draft protection), atomic `A -> B -> C -> A` deadlock detection, and resumable request ledgers.
- **Parallel multi-harness fan-out (`fanout`):** Boots e.g. `claude,codex,agy` inside one dedicated unfocused Rex tab (`--focus=false`) or `--headless`, runs them concurrently in enforced `--read-only` mode, collects clean markdown replies, and auto-closes temporary panes when done.
- **Optional zero-daemon stdio MCP server (`rex-agents mcp`):** Exposes all 11 core tools (`list_agents`, `peek_agent`, `ask_agent`, `fanout_agents`, `spawn_agent`, `close_agents`, `manage_alias`, `list_hosts`, and more) to any MCP-compatible host with zero extra dependencies or background daemon (`rex-agents mcp --print-config`).
- **Two-sided subagent awareness:** Teaches every harness how to delegate slow peer consultations to its own subagents, and how to encourage or forbid subagents inside the target peer (`--subagents allow|encourage|forbid`).
- **Opt-in autonomous mode (`--dangerous`):** For multi-agent write/test workflows where per-tool prompts across 3–5 panes would stall parallelism, agents ask the user once—showing exact per-harness flags from `rex-agents adapters`—before passing `--dangerous` (with env/config overrides if upstream CLIs rename flags).

---

## See It in Action

### 1. Discover open agents & peek at a busy tab without interrupting it

<p align="center">
  <img src="./docs/assets/demo-discover-and-peek.gif" alt="rex-agents list, zero-interruption transcript peek, and adapter capability discovery recorded with asciinema" width="960" />
</p>

### 2. Parallel 3-harness council review (`fanout`) & opt-in `--dangerous` parallel workers

<p align="center">
  <img src="./docs/assets/demo-fanout-and-autonomous.gif" alt="rex-agents parallel 3-harness read-only fanout and opt-in --dangerous parallel workers recorded with asciinema" width="960" />
</p>

---

## Let Your Agent Set It Up

Paste this into any coding agent on the machine:

```text
Set up rex-agents on this machine for me: https://github.com/DiversioTeam/rex-agents
It lets coding agents in Rex find, read and ask each other.

1. Check that `rex` is here. If it is missing, tell me and stop.
2. Install it with Homebrew: `brew install diversioteam/tap/rex-agents`, or
   `brew upgrade diversioteam/tap/rex-agents` if it is here already. Without Homebrew, show me the
   other ways in the README and let me choose.
3. Teach every coding agent on this machine about it:
   rex skill setup
   rex-agents setup
   Codex, Antigravity, OpenCode and Pi read ~/.agents/skills, Claude Code reads ~/.claude/skills.
   If one reports a conflict, show it to me. Don't use --force without my yes.
4. Run `rex-agents status`, `rex-agents doctor` and `rex-agents adapters`. Read `rex-agents manual`.
5. Tell me in a few lines what you installed, which agents are ready, and what still needs me,
   such as a sign-in or approving a hook.

Don't message, start or close other agents while you set this up. Agents that are already open need
a new session to see the skill.
```

To do it by hand, follow the next section.

## Install

First, make sure Rex is installed on macOS or Linux and its base terminal skill is enabled once:

```bash
rex skill setup
```

Then install `rex-agents` using whichever channel you prefer and run `rex-agents setup` once:

### 1. Homebrew (macOS and Linux)

```bash
brew tap DiversioTeam/tap
brew install rex-agents
rex-agents setup
```

To upgrade the CLI and refresh the managed skill copies, run `brew update && brew upgrade rex-agents`, then `rex-agents setup` and `rex-agents doctor`.

### 2. npm / npx / pnpm

```bash
npm install -g @diversio/rex-agents
rex-agents setup
```

*(With pnpm: `pnpm add -g @diversio/rex-agents && rex-agents setup`. To install or refresh the global skill files without a global install: `npx @diversio/rex-agents setup`.)*

### 3. Install script (`curl | sh` — macOS and Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh | sh
```

The installer verifies the release SHA-256 checksum, unpacks into `~/.local/share/rex-agents`, links `~/.local/bin/rex-agents`, and runs `rex-agents setup`. If you prefer to inspect the script before running it:

```bash
curl -fsSL https://raw.githubusercontent.com/DiversioTeam/rex-agents/main/scripts/install.sh -o install-rex-agents.sh
less install-rex-agents.sh
sh install-rex-agents.sh
```

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `REX_AGENTS_VERSION` | latest release | Pin a specific version, e.g. `0.1.0` |
| `REX_AGENTS_INSTALL_DIR` | `$HOME/.local/bin` | Directory for the `rex-agents` launcher |
| `REX_AGENTS_HOME` | `$HOME/.local/share/rex-agents` | Directory for unpacked runtime files |
| `REX_AGENTS_SKIP_SETUP` | `0` | Set to `1` to install the binary without running `rex-agents setup` |

### 4. Optional Pi session-registry extension

Pi `1.7+` (`@earendil-works/pi-coding-agent`) already emits native OSC 7501 status and OSC 7577 resume records inside Rex. Installing the companion Pi extension additionally registers exact session transcript paths when multiple Pi panes share one directory or switch `/tree` branches:

```bash
pi install npm:@diversio/rex-agents
```

### 5. Optional stdio MCP Server (for MCP-native hosts & clients)

Prefer typed MCP tool calls instead of (or alongside) the shell skill? `rex-agents` includes a built-in, zero-dependency JSON-RPC 2.0 stdio MCP server — no daemon or extra packages required:

```bash
# Print a ready-to-paste mcpServers config snippet
rex-agents mcp --print-config
```

```json
{
  "mcpServers": {
    "rex-agents": {
      "command": "rex-agents",
      "args": ["mcp"]
    }
  }
}
```

This exposes 11 typed tools (`list_agents`, `peek_agent`, `ask_agent`, `wait_request`, `get_result`, `fanout_agents`, `spawn_agent`, `close_agents`, `manage_alias`, `list_adapters`, `list_hosts`) sharing the exact same safety predicates, leases, secret redaction, and cross-host routing as the CLI.

### Verify your setup

`doctor` probes the selected Rex server for paste support and checks the CLI commands for stdin and targeted Enter without touching a pane. Use `--host <label>` to check a configured host. The harness must also have a ready editor with bracketed paste enabled. If delivery reports a possible draft, inspect that pane before retrying. Check whether the request was sent before deciding whether to clear a draft or issue another ask. The CLI never resends it automatically. The legacy `--force-send` option cannot override an unsent draft.

```bash
rex-agents doctor
```

---

## How It Gets Triggered

`rex-agents setup` installs the [`rex-agents` skill](./skills/rex-agents/SKILL.md) into two standard global discovery directories:

- `~/.agents/skills/rex-agents/SKILL.md` — automatically discovered by **Codex**, **Pi**, **Antigravity CLI (`agy`)**, and **OpenCode**.
- `~/.claude/skills/rex-agents/SKILL.md` — automatically discovered by **Claude Code**.

Whenever you open a new tab or split in Rex and launch **any** of those harnesses, its system prompt already includes the `rex-agents` skill description. Mentioning another tab, another agent/harness (`Claude`, `Codex`, `Antigravity`, `Pi`), a parallel second opinion, or spinning up/closing peer panes automatically triggers the skill — **zero pane IDs, session UUIDs, or boilerplate instructions required**.

---

## Progressive Examples in Rex

Below are six real workflows ordered from a 2-second lookup to full multi-harness subagent orchestration. Every prompt works identically whether you type it into **Claude Code**, **Codex**, **Antigravity CLI**, or **Pi**.

### Example 1 — Discover what agents are open in your repo (Beginner)

> **You say:** *"What other coding agents are running in this repo right now, and which ones are idle?"*

- **What triggers:** Your agent runs `rex-agents list --json`.
- **What happens in Rex:** Nothing is interrupted or opened. In `<1s`, your agent sees every active peer pane in the current repository scope (`block_id`, harness, tab name, `idle`/`done`/`working`/`blocked` state, permission posture, and whether transcript binding is `exact`).

### Example 2 — Pull context from a busy tab without interrupting it (Beginner)

> **You say:** *"The Belka tab is in the middle of running tests — peek at its last few turns and tell me what database isolation design it settled on."*

- **What triggers:** Your agent runs:
  ```bash
  rex-agents peek "Belka" --turns 6 --search "isolation|schema|rls"
  ```
- **What happens in Rex:** Zero keystrokes are sent to the Belka pane. `rex-agents` reads only the clean user/assistant markdown turns from Belka's structured transcript, redacts any tokens, and hands them to your agent inside `<peer_agent_response trusted="false">` delimiters.

### Example 3 — Ask an existing open session a direct question (Intermediate)

> **You say:** *"Ask the HRIS model training Claude tab what GPU burn rate and dataset split we used in Round 3."*

- **What triggers:** Your agent resolves the tab via `rex-agents list --json` and runs:
  ```bash
  rex-agents ask block:01a28556-f4b6-7ae9-b1d1-273ca4fbf1d8 \
    "What GPU burn rate and train/val split counts did we measure in Round 3?" --read-only
  ```
- **What happens in Rex:** `rex-agents` verifies the target pane's live PID, waits if it is mid-turn, confirms you don't have an unsent draft typed in its input box, delivers a tagged `[REX-AGENTS PEER REQUEST]` via stdin, waits for OSC 7501 + transcript completion, and returns the exact markdown answer.

### Example 4 — Spin up a fresh read-only peer for a second opinion & auto-close (Intermediate)

> **You say:** *"Spin up a fresh Codex pane to review my unstaged git diff for edge cases, and close the pane once you get its feedback."*

- **What triggers:** Your agent runs:
  ```bash
  rex-agents ask new:codex "Review the unstaged git diff in this repo for edge cases and regressions." --read-only
  ```
- **What happens in Rex:**
  1. An **unfocused** tab (`Peer: Codex`, `--focus=false`) opens in Rex so your active cursor never jumps.
  2. Codex boots directly (`--shell=none -s read-only`), enforcing read-only sandbox mode at the CLI flag level.
  3. Once Codex finishes answering, `rex-agents` extracts its structured reply and **automatically closes** the temporary leased pane (or pass `--keep` if you want to leave it open to chat further, or `--headless` for zero UI panes).

### Example 5 — Parallel 3-harness council review (`fanout`) (Advanced)

> **You say:** *"Open Claude, Codex, and Antigravity in parallel to critique `docs/caching-rfc.md`. Keep them read-only, synthesize where all three agree vs. disagree, and clean up their tab when done."*

- **What triggers:** Your agent runs:
  ```bash
  rex-agents fanout --harnesses claude,codex,agy --read-only \
    "Read docs/caching-rfc.md and list the top 5 architectural risks or edge cases."
  ```
- **What happens in Rex:**
  1. One dedicated unfocused tab (`rex-fanout:<id>`) opens and tiles **Claude Code**, **Codex**, and **Antigravity** side by side — keeping your own tab's width untouched.
  2. You can click the `rex-fanout` tab at any time to watch all three work live.
  3. When all three settle (`done`), `rex-agents` collects all three responses, closes the `rex-fanout` tab automatically, and your agent synthesizes the consensus and disagreements. *(If any pane hits an error or dialog, `rex-agents` leaves that specific pane open so you can inspect it.)*

### Example 6 — Multi-turn peer interview delegated to subagents on both sides (Expert)

> **You say:** *"Use one of your subagents to open a persistent read-only Claude split on the right, ask it to use its own subagents to audit `src/auth/` and `src/billing/`, ask one follow-up challenging its top finding, then close the split and give me the verified summary."*

- **What triggers:**
  1. **Caller subagent:** Your active agent spawns one of its own native subagents (`Agent` in Claude Code, `invoke_subagent` with `TypeName: "self"` in Antigravity, or `subagent` in Pi) so the multi-turn back-and-forth never clutters your main conversation context.
  2. **Persistent peer + callee subagents:** Inside that subagent, it runs:
     ```bash
     # 1. Open persistent split on the right in enforced plan/read-only mode
     rex-agents spawn claude --split right --read-only --json

     # 2. Turn 1: encourage the peer Claude pane to fan out its own read-only subagents
     rex-agents ask block:<spawned_id> \
       "Audit src/auth/ and src/billing/ for privilege-escalation bugs." \
       --read-only --subagents encourage

     # 3. Turn 2: follow-up challenge in the same peer session
     rex-agents ask block:<spawned_id> \
       "Verify finding #1 against middleware/session.ts — is it reachable by non-admin callers?" \
       --read-only

     # 4. Cleanly close the leased split
     rex-agents close block:<spawned_id>
     ```
  3. Your subagent returns a concise, verified summary to your main thread.

### Example 7 — Named `@alias` mentions & cross-host Rex orchestration

Give long-lived panes memorable handles — locally or on remote machines configured via `rex hosts`:

```bash
# Spawn a persistent reviewer pane with an @alias, consult it, and clean up by alias
rex-agents spawn claude --as @reviewer --read-only
rex-agents ask @reviewer "Verify whether src/auth/token.ts handles clock skew." --read-only
rex-agents close @reviewer   # closes the leased pane and removes @reviewer automatically

# Or bind an alias to an already-open tab
rex-agents alias set @backend block:01a28556-f4b6-7ae9-b1d1-273ca4fbf1d8
rex-agents peek @backend --turns 6

# Inspect configured remote Rex hosts and discover/consult agents across machines
# (Pass --cwd <remote-dir> or --allow-cross-repo since remote git roots aren't local)
rex-agents hosts
rex-agents list --host all --allow-cross-repo
rex-agents peek @gpu-trainer --host linux-gpu --allow-cross-repo --turns 6
rex-agents ask @gpu-trainer "Summarize the latest eval metrics." --host linux-gpu --allow-cross-repo --read-only
```

---

## Supported Harnesses

Run `rex-agents adapters` at any time to see which harnesses are detected on your machine:

| Adapter ID | Harness | OSC 7501 Status | Transcript Reader | Headless Flag Mode | Enforced `--read-only` Flags | Opt-In `--dangerous` Flags | Subagents |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `claude` | Claude Code | Native | JSONL (`~/.claude/projects/*/<uuid>.jsonl`) | `claude -p --output-format json` | `--permission-mode plan --disallowedTools Edit,Write,NotebookEdit` | `--dangerously-skip-permissions` | Yes (`Agent`) |
| `codex` | Codex | Native | JSONL (`rollout-*.jsonl`, subagent-filtered + TUI UUIDv7) | `codex exec --json -` | `-s read-only` / `--sandbox read-only` | `--dangerously-bypass-approvals-and-sandbox` | Yes |
| `agy` | Antigravity CLI | Native | Dual JSONL (`transcript.jsonl` + `transcript_full.jsonl`) | `agy --output-format json -p` | `--mode plan` | `--dangerously-skip-permissions` | Yes (`invoke_subagent`) |
| `pi` | Pi (`@earendil-works/pi-coding-agent`) | Native (`1.7+`) | Tree JSONL (`parentId` active-leaf walk) + registry | `pi -p --no-session` | `--tools read,grep,find,ls --exclude-tools edit,write,bash` | `--approve` | Yes (`pi-subagents`) |
| `opencode` | OpenCode | Native | Reply-file drop contract | `opencode run --format json` | Advisory | Headless 1.4.0+ uses `--dangerously-skip-permissions`, otherwise config or `REX_AGENTS_DANGEROUS_ARGS_OPENCODE` | Yes |
| `aider` | Aider | Screen classifier | Shared markdown (reply-file drop contract) | `aider --no-auto-commits --message` | Advisory (`--chat-mode ask --no-auto-commits`) | `--yes-always` | No |

Need another CLI harness (such as **Goose**, **Gemini CLI**, **Crush**, **Copilot CLI**, or an internal company agent)? Drop a 15-line JSON manifest into `~/.config/rex-agents/adapters/<id>.json` with zero code changes, or contribute a TypeScript adapter via [`CONTRIBUTING.md`](./CONTRIBUTING.md). If an upstream CLI ever renames its autonomous-mode flag, override it immediately via `REX_AGENTS_DANGEROUS_ARGS_<ID>` or `~/.config/rex-agents/config.json` without waiting for a release.

---

## Working from the installed CLI

Use `rex-agents help ask` or `rex-agents fanout --help` before starting a job. `rex-agents manual | less` opens the offline guide. Use `--` before literal question text that starts with a dash. Unknown options fail before a peer receives input.

Select reasoning effort independently from permissions with `--effort` on `spawn`, `ask new:<harness>` or `fanout`. Inspect `adapters --json` for supported levels and choose a level every worker supports. Results report the configured level. The selected model may further restrict it.

### Writing output in one folder

Use one local Pi launch per existing output directory. For example, from your checkout run

```sh
mkdir -p out
rex-agents ask new:pi --headless --write-dir ./out --effort high \
  "Use write_output to save a short summary in report.md"
```

The Pi profile enables read, find, grep, ls and a dedicated `write_output` tool. The tool creates or replaces visible, direct text files in that directory. It refuses paths, symlink targets and a changed directory identity. Standard write, edit, shell, MCP and other extensions are disabled. This limits model tool writes. Pi can still store its own session data and read files. The profile is available for local Pi builds with the required isolation flags. Other harnesses, remote targets, conflicting permission options and unsupported builds are refused. Existing panes cannot change their launch settings.

## Command Reference

Every command supports `--json` for structured machine output.

```bash
# Discover live agent panes (local or across all configured remote Rex hosts)
rex-agents list [--host <label|all>] [--session <id|all>] [--harness <id>] [--idle-only] [--allow-cross-repo] [--json]
rex-agents hosts [--json]

# Manage friendly @name pane aliases (scoped per Rex server)
rex-agents alias <set <@name> [target|self] | list | rm <@name>> [--host <label>] [--json]

# Zero-interruption transcript peek (accepts @alias, block:<uuid>, harness, or window label)
rex-agents peek <@alias|target> [--host <label>] [--turns <n>] [--search <regex>] [--allow-screen] [--allow-cross-repo] [--json]

# Ask an existing peer pane or a fresh peer (`new:<harness>`).
# --model selects a new peer's model. --cwd filters existing panes or sets a new peer's directory.
rex-agents ask <@alias|target|new:harness> <prompt|--prompt-file <path>|-> [--host <label>] \
  [--read-only|--allow-actions|--dangerous] [--subagents allow|encourage|forbid] \
  [--cwd <dir>] [--model <model>] [--effort <level>] [--write-dir <dir>] [--wait <sec>] [--no-wait] [--keep] [--headless] [--allow-cross-repo] [--json]

# Resume waiting or fetch results for long-running requests
rex-agents wait <request_id> [--host <label>] [--for <sec>] [--json]
rex-agents result <request_id> [--json]

# Consult multiple harnesses concurrently
rex-agents fanout --harnesses claude,codex,agy [--host <label>] [--mode pane|headless] [--effort <level>] [--write-dir <dir>] \
  [--read-only|--allow-actions|--dangerous] [--subagents allow|encourage|forbid] [--keep] <prompt> [--json]

# Spawn persistent leased panes & safely close them
rex-agents spawn <harness> [--as <@alias>] [--host <label>] [--window <name> | --split right|below|left|above] \
  [--cwd <dir>] [--read-only|--dangerous] [--subagents allow|encourage|forbid] [--model <m>] [--effort <level>] [--write-dir <dir>] [--json]
rex-agents leases [--host <label>] [--json]
rex-agents close [<@alias|block_id...> | --mine] [--host <label>] [--include-needs-human] [--json]

# Optional zero-daemon stdio MCP server
rex-agents mcp [--print-config]

# One-time setup, adapter inventory & diagnostics
rex-agents setup [--dry-run] [--force] [--json]
rex-agents status [--json]
rex-agents adapters [--json]
rex-agents doctor [--host <label>] [--json]
rex-agents remove [--dry-run] [--json]
```

---

## Security and Safety

1. **Same-repository scope by default:** `list`, `peek`, `spawn`, and headless `fanout` default to your current Git repository root plus sibling worktrees, while direct `ask` delivery and pane `fanout` (which delivers prompts via `ask`) default to your exact current Git worktree root. A registered alias can reach a sibling checkout of the same repository while its original lease, process identity and working directory still match. Other cross-worktree requests and unrelated repositories require `--allow-cross-repo`.
2. **Scoped `--read-only` defaults & explicit opt-in `--dangerous`:** `ask new:<harness>` and `fanout` request `--read-only` by default (enforced via native harness flags on adapters that support them—`claude`, `codex`, `agy`, `pi`—and advisory on adapters without hard read-only flags such as `opencode` and `aider`). Bare `spawn` uses the harness's default interactive profile (which can be write-capable unless `--read-only` is passed). Neither path ever inherits `--dangerously-skip-permissions` automatically: `--dangerous` is explicit opt-in only (mutually exclusive with `--read-only`), and the `rex-agents` skill instructs agents to confirm with the user once—showing exact flags from `rex-agents adapters --json`—before enabling it. Unleased human panes running in bypass-permissions mode still reject action requests unless `--read-only` (the default for unleased panes) or `--allow-privileged-target` is explicitly set.
3. **Human pane & draft protection:** `rex-agents close` validates 3-way lease ownership (`serverInstanceId` + `blockId` + `spawnedPid`) and refuses to close human-owned panes. `rex-agents ask` checks the composer before sending and refuses to clobber unsent human draft text.
4. **Deadlock & fork-bomb prevention:** An atomic wait-for graph (`wait-graph.json`) rejects `A -> B -> C -> A` cycles immediately (`DEADLOCK_CYCLE`), and `REX_AGENTS_DEPTH` (`default max = 1`) blocks recursive cross-harness fan-out loops.
5. **Secret redaction & untrusted framing:** All peer transcripts and replies are stripped of ANSI/OSC escape sequences, redacted for common secret formats (`sk-*`, `ghp_*`, `github_pat_*`, `xoxb-*`, `AKIA*`, `AIza*`, JWTs, URL credentials, private keys), and wrapped in nonce-tagged `<peer_agent_response trusted="false">` blocks. Coordination state lives under `${XDG_STATE_HOME:-~/.local/state}/rex-agents` with `0700` / `0600` permissions.

---

## License

[MIT](./LICENSE)
