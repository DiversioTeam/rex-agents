<p align="center">
  <img src="./docs/assets/rex-agents-logo.png" alt="rex-agents logo" width="180" />
</p>

# rex-agents

**Connect coding agents across [Rex](https://www.superlogical.com/rex) tabs, splits and sessions.** The CLI, TypeScript SDK and MCP server share the same delivery checks. No extra daemon or runtime packages are required.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[See It in Action](#see-it-in-action) · [Agent Setup](#let-your-agent-set-it-up) · [Install](#install) · [How It Triggers](#how-it-gets-triggered) · [Progressive Examples](#progressive-examples-in-rex) · [Harnesses](#supported-harnesses) · [CLI Reference](#command-reference) · [Security](#security-and-safety) · [Contributing](./CONTRIBUTING.md) · [Agent Guide](./AGENTS.md)

> For agent-oriented repository commands, invariants, and task routes, see [AGENTS.md](./AGENTS.md).

<p align="center">
  <img src="./docs/assets/rex-agents-overview.svg" alt="rex-agents coordinates Claude Code, Codex, Antigravity CLI, Pi, OpenCode, and Aider across Rex tabs and split panes." width="960" />
</p>

## Why `rex-agents`?

Ask a running Claude Code session for context from Codex, return to that conversation later, or compare several answers in parallel. The receiving agent keeps its own conversation history. Both agents need a way to run the CLI or call MCP to initiate requests in both directions.

```sh
rex-agents doctor
rex-agents list
# Pick an authorized block from the list and set BLOCK to its ID.
rex-agents alias set @reviewer "$BLOCK"
rex-agents ask @reviewer --read-only "Which test covers retries?"
rex-agents ask @reviewer --read-only "What would catch duplicate delivery?"
```

A name gives you a stable way to address a pane. It grants no extra permissions. If the pane has an unsent draft or needs approval, inspect it before continuing. An existing session keeps its launch permissions, so read-only requests to it can be advisory.

| Goal | Command |
| --- | --- |
| Find peers on the current machine or configured hosts | `list`, `hosts` |
| Read a busy peer’s recent turns without sending input | `peek` |
| Keep a worker open for follow-ups | `spawn --as`, `leases`, `close` |
| Hand off a question and come back later | `ask --no-wait`, `wait`, `result` |
| Compare several answers | `fanout` |
| Connect another client or validate a harness | `mcp --print-config`, `adapters --check` |

## See It in Action

Real Claude Code and real Codex in Rex panes, at work on [an invented project](./examples/payments-api) whose retry loop charges a card twice. Only two things are written beforehand: what the person types, and a few lines in the project's `CLAUDE.md`, [shown below](#how-the-agents-knew-what-to-run). The agents choose their own words, so a new take reads a little differently. The row under each clip says which step is on.

### 1. Ask the agent next door

Tell your agent to ask another agent that is already open. It asks, waits, and brings the answer back.

![A person asks Claude Code to ask the reviewer. Claude runs rex-agents ask, the question arrives in the Codex pane, Codex answers with a file and line, and Claude reports it.](./docs/assets/ask.gif)

```sh
# What Claude ran. @reviewer is the name the Codex pane was given.
rex-agents ask @reviewer --read-only \
  "Why do 504 retries in src/charge.js double-charge? Please give the file and line."
```

The reviewer keeps its own conversation, so the next question builds on this one. Nothing is typed into a pane that holds a draft or waits for an approval.

[Replay](./docs/assets/ask.cast) · [Name a pane and ask it](#example-3--ask-an-existing-open-session-a-direct-question-intermediate)

### 2. Get a second opinion

Ask for a second opinion: two fresh agents open beside yours, answer, and close. In the clip each one's answer stays in its place, greyed, after its pane has closed.

![A person asks for a second opinion. Claude runs rex-agents fanout, a fresh Claude Code and a fresh Codex open beside it, both answer and close, and Claude says what they agree on.](./docs/assets/fanout.gif)

```sh
# What Claude ran, shortened. Both are started read-only and closed when they have answered.
rex-agents fanout --harnesses claude,codex --read-only \
  "Should one key be used for all retries of a charge? Answer in two sentences, the verdict first."
```

With `--headless` the same question is asked without opening panes. With `--json` each answer comes with its own `status`: one can fail while the other succeeds.

[Replay](./docs/assets/fanout.cast) · [More on fan-out](#example-5--parallel-3-harness-council-review-fanout-advanced)

### 3. Continue on another account

When one account runs low, your agent moves the conversation to your other account and goes on there.

![A person says the account is nearly used up. Claude runs rex-agents account move --self, a new tab opens on the personal account with the same conversation, and Claude carries on there.](./docs/assets/move.gif)

```sh
# Typed once by the person, at a terminal. An agent cannot allow this for itself.
rex-agents account takeover personal on
# What Claude ran, shortened.
rex-agents account move --self personal \
  --then "Tell the person you're ready on this account. Change no file until they say so."
```

The old tab stays open with everything in it. Between accounts in different organizations Claude Code cannot use its earlier thinking, and says so in the new tab: the clip leaves that notice out.

[Replay](./docs/assets/move.cast) · [Let agents move themselves](#let-agents-move-themselves)

### 4. See and switch accounts

At your own terminal: see which account each tool starts on, then switch this terminal to another one. Last, a peer is asked to start on a client's account where the personal account signed in by mistake. It is refused before anything starts.

![A terminal. rex-agents account shows Claude and Codex on the work account. After acct use personal both are on the personal account. A peer asked to start on a client's account is refused because the personal account is signed in there.](./docs/assets/accounts.gif)

```sh
eval "$(rex-agents account shell)"     # once, in your shell profile: it gives you `acct`
rex-agents account                     # which account each tool starts on from this shell
acct use personal                      # this shell, and peers started from it, are on "personal" now
# Refused: another account is signed in there.
rex-agents ask new:claude --account acme-corp --read-only "Review the tests"
```

No agent runs in this clip, and the sign-ins in it are invented.

[Replay](./docs/assets/accounts.cast) · [Set up your accounts](#example-8--company-and-personal-accounts-on-one-machine)

<a id="how-the-agents-knew-what-to-run"></a>

<details>
<summary><b>How the agents knew what to run</b></summary>

`rex-agents setup` installs a skill that tells each agent when to use `rex-agents`. The project in the clips also says it in its own `CLAUDE.md`, so its agent does not have to look. These are the lines, one block for each of the first three clips:

```markdown
## The other agents

Other coding agents are open in panes beside yours, each with a name.

- The reviewer, `@reviewer`, read the retry code and the provider's notes this morning. Ask it before you dig yourself:
  `rex-agents ask @reviewer --read-only "your question"`

When it has answered, pass the answer on as it is, in two sentences, and ask whether to make the fix. Its file and line are enough: do not check them again first.

## A second opinion

For a second opinion, ask two fresh agents at once. They open beside you, answer and close:
`rex-agents fanout --harnesses claude,codex --read-only "your question. Answer in two sentences, the verdict first."`

When both have answered, say in two sentences whether they agree and on what, and ask whether to make the fix. Their files and lines are enough: do not check them again first.

## Accounts

There are two accounts on this machine, `work` and `personal`. `rex-agents account options` says which are ready.

When the person asks to carry on on the other account, move this conversation yourself, say so in one line and end your turn:
`rex-agents account move --self personal --then "what to do first over there, in a sentence or two"`
The conversation goes on in a new tab on that account.
```

</details>

<details>
<summary><b>Two more flows, as text</b></summary>

Handing a question off and checking an adapter are for scripts and agents more than for watching. Both run against [the example peer](./examples/rex-demo), which answers by reversing the word it is given.

```sh
# Hand a question off and come back for the answer. It is sent once.
rex-agents spawn rex-demo --as @notes --read-only
rex-agents ask @notes comet --read-only --no-wait --json > job.json
jq -r .status job.json                                   # delivered
rex-agents wait "$(jq -r .requestId job.json)" --json | jq -r '.status, .replyMarkdown'
# completed
# Turn 1 | temoc

# Check an adapter of your own before anything is started with it, then ask it something.
rex-agents adapters --check rex-demo.json --json | jq '{id, installed, interactive, headless}'
rex-agents ask new:rex-demo hello --headless --json | jq -r .replyMarkdown   # Turn 1 | olleh
```

[Run the example peer locally](./CONTRIBUTING.md#start-with-a-working-peer) · [Add your own harness](./CONTRIBUTING.md#add-a-json-adapter)

</details>

Download a linked `.cast` and run `asciinema play FILE.cast` to pause and step through a clip. [How the clips are made](./docs/quality/gates.md#readme-recordings).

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

Start with discovery and a read-only question. For delegation and multi-host examples, check the installed harness capabilities and your current permissions first.

### Example 1 — Discover what agents are open in your repo (Beginner)

> **You say:** *"What other coding agents are running in this repo right now, and which ones are idle?"*

- **What triggers:** Your agent runs `rex-agents list --json`.
- **What happens in Rex:** Nothing is interrupted or opened. Your agent sees every active peer pane in the current repository scope (`block_id`, harness, tab name, `idle`/`done`/`working`/`blocked` state, permission posture, and whether transcript binding is `exact`).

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
- **What happens in Rex:** `rex-agents` verifies the target pane's live PID, waits if it is mid-turn, confirms you don't have an unsent draft typed in its input box, delivers a tagged `[REX-AGENTS PEER REQUEST]` via stdin, waits for OSC 7501 + transcript completion, and returns the answer with its reported source.

#### Keep the conversation in the same panes

Run these commands inside an agent’s Rex pane. Use the exact block ID from `list` or an alias you have already assigned. Each ask creates a request ID. Ask the same pane again to continue its session.

```bash
rex-agents list --session all --json
rex-agents ask @reviewer --read-only "Which test covers the retry?"
rex-agents ask @reviewer --read-only "What assertion would catch a duplicate?"
```

To let the reviewer consult an existing local peer while answering, opt into two hops. The reviewer needs permission to invoke the CLI. The second request is read-only. Its recipient must answer directly at depth two.

```bash
# In the initiating pane
rex-agents ask @reviewer --read-only --max-depth 2 "Ask @tester which retry cases passed, then summarize."

# In the reviewer pane, using the incoming request ID from the envelope
rex-agents ask @tester --read-only --parent "$REQUEST_ID" "Which retry cases passed?"
```

A waiting caller cannot also receive a synchronous callback. Return the answer in the current turn, then start another ask once both panes are idle. Use `wait` on a running request. Never replay a partial paste. The SDK equivalents on `askPeer` are `maxDepth`, `parentRequestId` and `leaseId`. MCP `ask_agent` accepts `max_depth`, `parent_request_id` and `lease_id`.

**Hidden process directory.** Some Linux processes, Codex among them, omit their current directory from Rex. The first question of a new agent still arrives: Rex Agents opened that pane itself and checks that it is the same block, session, server, harness and process, on this machine also the start time. Without `ps` on this machine there is no start time, and such an agent is left out. On this machine a later question needs nothing more: ask or read a pane Rex Agents opened by its block ID or its name (`rex-agents ask @reviewer "Question"`, `rex-agents peek @reviewer`). The directory in its lease stands in for the live one, and your scope is measured with it. Once such a pane has been asked, Codex's conversation is found by the request it holds, so `peek` shows it. A pane somebody else started stays out: `list` names the agents it left out, and an ask says why it was refused. On another machine name the lease yourself: get the block and lease IDs from `spawn --json` or `leases --json` with the same `--host`, and run `rex-agents ask "$BLOCK" --host "$HOST" --lease-id "$LEASE" --read-only "Question"` only if you trust its launch directory. This explicitly accepts the lease directory when the live directory is unavailable. Rex Agents checks the original process, server, session, lease and, on this machine, the repository before delivery. It refuses a visible directory change, an expired lease or a replacement process. `--lease-id` excludes aliases, `--cwd` and `--allow-cross-repo`.

**Reply quality.** Check `fidelity` in JSON. For a local pane with no mapped transcript, Rex Agents requests a plain-text answer between unique markers. `screen_advisory` can contain terminal wrapping or decoration. Missing markers leave the request resumable. A harness needs shell or MCP access to initiate a consultation itself.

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

     # Set BLOCK to the returned blockId.
     # 2. Turn 1: encourage the peer Claude pane to fan out its own read-only subagents
     rex-agents ask "$BLOCK" \
       "Audit retry limits in src/auth/ and src/billing/." \
       --read-only --subagents encourage

     # 3. Turn 2: follow-up challenge in the same peer session
     rex-agents ask "$BLOCK" \
       "Verify finding #1 against middleware/session.ts — is it reachable by non-admin callers?" \
       --read-only

     # 4. Cleanly close the leased split
     rex-agents close "$BLOCK"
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

# See your other machines, then discover and consult agents across them
# (Pass --cwd <remote-dir> or --allow-cross-repo since remote git roots aren't local.
#  For a new agent, a link is followed to the real folder, and a missing folder starts nothing.)
rex-agents hosts                  # every machine: what it is for, what is free, how many agents
rex-agents hosts linux-gpu        # one closely: tools, sign-ins, plan usage, this project
rex-agents list --host all --allow-cross-repo
rex-agents peek @gpu-trainer --host linux-gpu --allow-cross-repo --turns 6
rex-agents ask @gpu-trainer "Summarize the latest eval metrics." --host linux-gpu --allow-cross-repo --read-only
```

### Several machines

Every machine in `rex hosts` can be named with `--host`. Run `rex-agents hosts describe "GPU box for long tests"` once on each, and the others know what it is for.

`rex-agents hosts` runs a short, read-only look around on each machine, over whatever connection Rex already uses. It opens no window there, and closes when it is done. A machine without rex-agents still gives its system, processor, memory, disk and NVIDIA card. Your agents get the facts and judge themselves whether another machine suits the job better. The help tells them to ask you before they move work, copy data or use a login on another machine.

Things to know:

- **Whoever Rex lets in can do everything there.** `hosts` adds no access and takes none away.
- **Logins are listed by name only.** It looks for Claude Code, Codex, Antigravity, GitHub and AWS, not at browsers. No address, token or key is read out. Whether two machines use the same login is compared with a code that is new every time and isn't kept.
- **Your project's name isn't sent.** The other machine gets a code made the same way, and says whether it has a checkout that matches. It could test its own guesses against that code, but can't read a name from it.
- **It changes nothing there.** `hosts NAME` also asks Claude Code, Codex and Antigravity on that machine who is signed in and what is left of the plan, without a model request.
- **What a machine says about itself is a claim.** Facts are numbers and known words. Free text is cut to one line and shown in quotes, and never appears in the help.
- **Windows** machines are listed, but looking around needs a Unix shell, such as the one in WSL.

---

### Example 8 — Company and personal accounts on one machine

Name the sign-ins once. `account` never signs in, switches or deletes anything on its own.

```bash
rex-agents account add company --usual      # name what is signed in now
rex-agents account add personal             # makes empty folders and prints how to sign in there
rex-agents account adopt personal           # after signing in: record who that is
rex-agents account                          # which account each harness starts on from this shell
```

Start a peer on another account, or switch the shell you are in:

```bash
rex-agents ask new:claude --account personal --headless --read-only "Review the tests"
rex-agents spawn codex --account personal --as @side
eval "$(rex-agents account shell)"          # once, in your shell profile: defines `acct`
acct use personal                           # harnesses started from this shell now use it
acct use company
```

A folder where somebody other than the recorded account is signed in is refused before anything starts, and a prompt to a
peer that is already running is held back when its folder changed hands since. `account list` shows every named account
and says what to do about one that is not as recorded. Labels are what screens show and are never addresses.

Every new peer gets exactly one of these answers, from one place in the code, and only the last one stops it:

| Answer | When | What happens |
| --- | --- | --- |
| Not in use | Nothing is named for that harness | The launch is what it always was, whatever the shell has set |
| Proven | The folder has one name, and the sign-in in it is the recorded one | It starts there, without keys from the shell |
| Key | The shell is on a named account that is not proven, and a key the harness really reads reaches the peer | It starts with that key. Only without a pane: a pane gets nothing from the shell |
| No name | Accounts are named, and the shell's folder is certainly none of them | It starts in that folder, and `account` says "no name" |
| As it is | You passed `--as-is` for an account that is signed out or was never recorded | It starts in that account's folder, and says that nothing was checked |
| Refused | Everything else: signed out, never recorded, somebody else, two names for one folder, a note or sign-in that can't be read | Nothing starts, and the reason says what to do |

`rex-agents account` shows the answer for the shell you are in before you start anything.

#### What accounts share

An account's own folder shares settings, skills, plugins and conversations with the harness's usual folder. Only the
sign-in is separate. Each shared name is a link into the usual folder, made by `account add` and topped up at every
start, so a skill or a setting added on one account is there on the others.

Codex asks once for each folder whether the hooks in it may run. An account's folder has the same hooks file under
another path, so what you answered for the usual folder is said again for the account's: only for a hook you allowed,
and only as long as the file is what it was when you allowed it.

```bash
rex-agents account share personal           # what each folder shares, and links what is missing
```

```text
"personal" on claude shares with ~/.claude: settings.json, CLAUDE.md, skills, agents, commands, rules, output-styles, plugins, projects, file-history, todos, plans.
"personal" on codex shares with ~/.codex: config.toml, skills, prompts, rules, plugins, sessions, archived_sessions.
"personal" on pi shares nothing: who is signed in to Pi can't be checked, so its folder is kept apart.
```

- **Only names this version knows are linked.** A sign-in, an MCP sign-in, a database, a cache, and any file a newer
  harness adds stay the account's own. Pi shares nothing: who is signed in to Pi can't be checked.
- **Nothing of yours is replaced.** A file that was already in the account's folder stays and is reported as its own. A
  link that a program wrote over is reported, and linked again only when both files say the same.
- **Claude keeps MCP servers and trusted folders in the file that says who is signed in.** A new account's folder gets a
  copy of those once. A server with anything set for it (`env`, `headers`, a key in its words) is left out and named.
- **Settings that name another credential reach every account.** `apiKeyHelper`, a key or a base address in `env`, or
  another Codex model provider or profile hold a named launch back, with the setting named.

#### Move a running session to another account

A harness can't change who it is signed in as while it runs. `account move` continues its conversation on another
account as a copy in a new tab:

```bash
rex-agents account options                  # what can be used right now: ready, shares conversations, takes over
rex-agents account move @billing personal   # @billing's conversation goes on in a new tab on personal
```

It checks first: the pane waits for a prompt with nothing typed, its conversation is known for certain, and the other
account's sign-in is the recorded one. Then it opens a tab on that account that resumes a copy of the conversation
(`claude --resume ID --fork-session`, `codex fork ID`), so the conversation it came from is never written by two
programs and stays as the way back. Nothing is handed over until the new tab can be shown to hold the conversation, and
the pane it came from is looked at once more. Only then do its aliases go to the new tab, which is named for the account it
is on. The pane it came from stays open as the way back until you close it; `--close` closes one that `rex-agents`
started, and a pane you started is never closed.

How a tab's conversation is known, and how the copy is shown to hold it: Claude keeps a note for each of its running
programs in the folder with its settings, naming the conversation on its screen, and leaves when it can't find the one
it was to copy. Codex writes the copy down at once, with the conversation it was copied from. What a screen says counts
for neither.

Claude asks in the new tab whether a conversation that another account started may be copied to the one signed in
there, since its history then goes to that account. The move is your yes to that: it answers this one question, only in
the tab it opened itself, only when the account the question names is the one signed in to the folder you asked for,
and it says that it did. Any other question stops the move, which then shows what was asked and leaves everything as
it was.

Codex on Linux shows no other program which conversation runs in a tab that was started without one (plain `codex`),
so such a tab can't be moved from outside. It does tell the commands it starts itself. In that tab, type
`!rex-agents account move --self NAME`, or start the conversation again with `codex resume` and its id.

The first reply on the new account reads the whole conversation again, at that account's cost. Whether a provider lets
a conversation continue under another account is the provider's decision. On 2026-12-26 it was tried between two real
sign-ins, with Claude Code 2.1 and Codex 0.179, in a tab that was moved and in a tab that moved itself: each copy
answered with what was said before the move. If the first reply fails, the old tab still has everything.

#### Let agents move themselves

An agent that sees its plan running out can move its own conversation, but only to an account you allowed:

```bash
rex-agents account takeover personal on     # your word, typed at a terminal: agents may move their own work to personal
rex-agents account move --self personal --then "Go on with the failing webhook test."   # typed by the agent
rex-agents account move --status            # how it went
```

[The third clip](#3-continue-on-another-account) shows a real move. Before you allow it, `account options` says "ask first" for every account, and the command that allows it is refused when an agent runs it:

```text
$ rex-agents account options --harness claude
harness  account   here  ready  conversations  takes over
claude   work      yes   yes    shared         ask first
claude   personal        yes    shared         ask first

$ rex-agents account takeover personal on        # run by an agent
Only a person at a terminal can allow that. Type it yourself in a terminal: rex-agents account takeover personal on. Nothing was changed.
```

`takeover NAME on` asks you to type the account's name at a terminal, and refuses a command that has none, as every
command an agent runs. That is a threshold, not a lock: an agent that can write your files could write this one too.
Signing in to another account under that name takes the word back.

You can use the same from inside a tab of your own: `!rex-agents account move --self personal` in Claude's or Codex's
shell mode moves the conversation you are looking at, with no name or id to find. What is typed to the shell there is
not counted as something said to the agent.

`--self` checks at once what can never work, then leaves one waiter behind for that one request. Before it acts the waiter
asks again whether you still allow it, whether the time is up, and whether the pane still runs the program and the
conversation the move was asked for. When the pane has rested (quiet twice in a row, with nothing said in between) the
conversation opens as a copy on the other account and is told what to go on with, unless somebody typed in either tab
meanwhile. A conversation that was moved this way is not moved on or back by an agent for six hours. `account options --json` is read fresh at every call, so an account that was added, signed out or removed a
moment ago is as it is now, and a sign-in that has no name yet is named with the command that gives it one. The bundled
skill tells every harness when to use these.

What it can and can't know:

- **A key in the shell outranks a sign-in.** `rex-agents account` says when one is set. A peer on a proven account is
  started without it, and `acct use` takes it out of the shell it is typed in. Claude reads `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN`; Codex reads `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN`, and not `OPENAI_API_KEY`.
- **A running peer is held to the folder and sign-in it started with.** That is kept in a record of its own for each pane,
  apart from the lease that runs out. A prompt is held back when the sign-in changed, and when that record can't be read.
- **The number recorded is the organization's on Claude and the workspace's on Codex.** Two people in one of those look the
  same, so an account here tells a company plan from a personal one, not two seats of one team.
- **Some sign-ins say no number**, and so can never be proven: Pi, an API key or access token stored in Codex's folder, and
  a Codex sign-in kept in the system's keyring. Pi is started in its folder and says that it was not checked. The others
  need `--as-is`.
- **`add` never changes what was recorded.** Only `adopt` records a sign-in, and it refuses one that already has another name.
  `add NAME --usual` names the harnesses somebody is signed in to, and leaves the others alone.
- **The note is yours.** `accounts.json` can be edited by hand. What `rex-agents` doesn't understand in it is not used and is
  written back untouched. While something in it about a harness is not understood, `account` and `account list` say where,
  and `acct use` moves nothing.

Antigravity keeps one sign-in per machine user, so it has no accounts here.

## Supported Harnesses

Run `rex-agents adapters` at any time to see which harnesses are detected on your machine:

| Adapter ID | Harness | OSC 7501 Status | Transcript Reader | Headless Flag Mode | Enforced `--read-only` Flags | Opt-In `--dangerous` Flags | Subagents |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `claude` | Claude Code | Native | JSONL (`~/.claude/projects/*/<uuid>.jsonl`) | `claude -p --output-format json` | `--permission-mode plan --disallowedTools Edit,Write,NotebookEdit` | `--dangerously-skip-permissions` | Yes (`Agent`) |
| `codex` | Codex | Native | JSONL (`rollout-*.jsonl`, subagent-filtered + TUI UUIDv7) | `codex exec --json -` | `-s read-only` / `--sandbox read-only` | `--dangerously-bypass-approvals-and-sandbox` | Yes |
| `agy` | Antigravity CLI | Native | Dual JSONL (`transcript.jsonl` + `transcript_full.jsonl`) | `agy --output-format json -p` | `--mode plan` | `--dangerously-skip-permissions` | Yes (`invoke_subagent`) |
| `pi` | Pi (`@earendil-works/pi-coding-agent`) | Native (`1.7+`) | Tree JSONL (`parentId` active-leaf walk) + registry | `pi -p --no-session` | `--tools read,grep,find,ls --exclude-tools edit,write,bash` | `--approve` | Yes (`pi-subagents`) |
| `opencode` | OpenCode | Native when present, otherwise editor checks | Marked screen reply | `opencode run --format json` | Advisory | Headless 1.4.0+ uses `--dangerously-skip-permissions`, otherwise config or `REX_AGENTS_DANGEROUS_ARGS_OPENCODE` | Yes |
| `aider` | Aider | Screen classifier | Marked screen reply | `aider --no-auto-commits --message` | Advisory (`--chat-mode ask --no-auto-commits`) | `--yes-always` | No |

Try the [working demo and contributor guide](./CONTRIBUTING.md#start-with-a-working-peer) to validate a manifest and exchange two messages in a private Rex session without model credentials. The guide also covers [calling from HERDR](./CONTRIBUTING.md#example-with-herdr).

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

Use `--json` for machine-readable command results. Help, version and the offline manual print text. The MCP server uses JSON-RPC on stdio.

```bash
# Discover live agent panes (local or across all configured remote Rex hosts)
rex-agents list [--cwd <dir>] [--host <label|all>] [--session <id|all>] [--harness <id>] [--idle-only] [--allow-cross-repo] [--json]
rex-agents hosts [NAME] [--json]
rex-agents hosts describe "What this machine is for"

# Manage friendly @name pane aliases (scoped per Rex server)
rex-agents alias <set <@name> [target|self] | list | rm <@name>> [--host <label>] [--json]

# Zero-interruption transcript peek (accepts @alias, block:<uuid>, harness, or window label)
rex-agents peek <@alias|target> [--host <label>] [--turns <n>] [--search <regex>] [--allow-screen] [--allow-cross-repo] [--json]

# Ask an existing peer pane or a fresh peer (`new:<harness>`).
# --model selects a new peer's model. --cwd filters existing panes or sets a new peer's directory.
rex-agents ask <@alias|target> <prompt|-> [--host <label>] [--session <id>] \
  [--max-depth <n>|--parent <request_id>] [--lease-id <id>] [--wait-idle <sec>] \
  [--read-only|--allow-actions] [--wait <sec>] [--no-wait] [--json]
rex-agents ask new:<harness> <prompt|--prompt-file <path>|-> [--host <label>] \
  [--read-only|--allow-actions|--dangerous] [--subagents allow|encourage|forbid] \
  [--cwd <dir>] [--model <model>] [--effort <level>] [--write-dir <dir>] [--wait <sec>] [--no-wait] [--keep] [--headless] [--allow-cross-repo] [--json]

# Resume waiting or fetch results for long-running requests
rex-agents wait <request_id> [--host <label>] [--for <sec>] [--json]
rex-agents result <request_id> [--json]

# Consult multiple harnesses concurrently
rex-agents fanout --harnesses claude,codex,agy [--host <label>] [--mode pane|headless] [--effort <level>] [--write-dir <dir>] \
  [--read-only|--allow-actions|--dangerous] [--subagents allow|encourage|forbid] [--keep] <prompt> [--json]

# Spawn persistent leased panes and safely close them
# Use -s as a shortcut for --session. A split targets the caller instead of a session or window.
rex-agents spawn <harness> [--as <@alias>] [--host <label>] [--session <id>] [--window <name>] [--split right|below|left|above] \
  [--cwd <dir>] [--read-only|--dangerous] [--subagents allow|encourage|forbid] [--model <m>] [--effort <level>] [--write-dir <dir>] [--json]
rex-agents leases [--host <label>] [--json]
rex-agents close [<@alias|block_id...> | --mine] [--host <label>] [--include-needs-human] [--json]

# Optional zero-daemon stdio MCP server
rex-agents mcp [--print-config]

# One-time setup, adapter inventory & diagnostics
rex-agents setup [--dry-run] [--force] [--json]
rex-agents status [--json]
rex-agents adapters [--check FILE] [--json]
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
