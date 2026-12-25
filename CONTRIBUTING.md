# Contributing to `@diversio/rex-agents`

## Start with a working peer

From a source checkout, run the example before changing code. It needs Node 20+ and pnpm. The [example peer](examples/rex-demo) counts turns and reverses the last line of each question. Its [JSON adapter](examples/rex-demo.json) describes both a terminal editor and a stdin command. Neither uses a model account.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
REX_DEMO_BIN="$PWD/examples/rex-demo" node dist/src/cli.js adapters --check examples/rex-demo.json --json
node --test dist/tests/demo.test.js
```

The first test checks the manifest and sends a headless question. The second test skips until you opt in. With a running local Rex server, run it from this same checkout.

```sh
REX_AGENTS_LIVE_DEMO=1 node --test dist/tests/demo.test.js
```

Expect **two passes, zero skips**. The test uses a private config, state directory and Rex session. It launches one interactive peer, sends a multiline question by alias, then sends a second by block ID with `--no-wait`. It resumes that request with `wait`, checks six concurrent replies, reads the original `result` and closes its own lease. See [the test](tests/demo.test.ts) for the exact calls and cleanup. The demo understands Rex bracketed pastes and the local reply markers. It has no ability to initiate a request.

## Choose the integration point

| What the tool can do | Where to start |
| --- | --- |
| Run a local command or call MCP | It can initiate a request today. Give it the CLI or the `ask_agent` tool, a working directory and an exact target. |
| Show a stable one-line prompt, accept bracketed paste and print a marked answer | Copy the JSON example. Use `promptPrefix` for an editor that extends to the bottom of the screen. |
| Run only one-shot commands | Set `"interactiveTui": false` and define `headless`. Test `ask new:<id> --headless`. Rex skips pane discovery and refuses pane launches for this adapter. |
| Render custom widgets, share a transcript store, or require different model flags per mode | Implement the TypeScript interface below. |
| Manage multiple terminals with its own focus and pane IDs | Use the hosted agent as a caller. Addressing an inner pane requires a transport with a stable inner target. |

### Example with HERDR

[HERDR](https://github.com/herdrdev/herdr) manages terminals. A shell or coding agent inside a local HERDR pane can call Rex. Launch the receiving agent directly in a dedicated Rex block. In the HERDR pane, use the same working directory, Rex server and adapter configuration. Set `sid` to the Rex session ID and `block` to an authorized test block from the list.

```sh
rex-agents list --session "$sid" --json
printf 'Reverse juniper and return the word alone.\n' |
  rex-agents ask "$block" - --session "$sid" --read-only --json
```

Check the returned request ID, target and answer. Send the answer back as the next question and check that the same block responds. A caller outside Rex appears as `cli`. If a tool runner filters environment variables, explicitly supply the shared `XDG_CONFIG_HOME`, `REX_AGENTS_STATE_DIR` and any custom binary override to its CLI command. Never borrow another pane’s `REX_BLOCK`.

The reverse route has a separate requirement. A HERDR pane such as `w1:p1` lives inside a HERDR session. Its focused pane can change while the outer process stays alive. Rex Agents excludes recognized nested multiplexers and rejects `herdr` as a manifest binary. A future transport would need to pin the server, session, inner terminal and agent process through paste, verification, Enter and reply collection. Until then, use a direct Rex block for a peer that must receive requests.

## Add a JSON adapter

Save the manifest as `~/.config/rex-agents/adapters/<id>.json` and apply `chmod 600`. Rex Agents skips group-writable and world-writable files. This example assumes a fictional `acme` CLI.

```json
{
  "schemaVersion": 1,
  "id": "acme",
  "displayName": "Acme CLI",
  "aliases": ["acme-agent"],
  "binaryNames": ["acme"],
  "envOverrideVar": "ACME_CLI_PATH",
  "interactiveArgs": ["session"],
  "readOnlyArgs": ["--read-only"],
  "dangerousArgs": ["--auto-approve"],
  "dangerousModeSummary": "Auto-approves tool calls via `--auto-approve`.",
  "headless": {
    "args": ["run"],
    "promptMode": "stdin",
    "outputFormat": "text"
  },
  "promptPrefix": "acme>",
  "modelFlag": "--model",
  "effortFlag": "--thinking",
  "effortLevels": ["low", "high"],
  "dialogBlockedRegex": "\\[y/n\\]|Allow tool",
  "supportsSubagents": false
}
```

### Validate and prove delivery

Before installing, run `rex-agents adapters --check ./acme.json` on the candidate. Replace `acme` with your adapter ID. Run the following in a shell inside Rex. Use a disposable test peer and review its actual permissions first. The example assumes the manifest is already installed under the directory above.

```sh
rex-agents adapters --check "${XDG_CONFIG_HOME:-$HOME/.config}/rex-agents/adapters/acme.json" --json
rex-agents doctor
printf 'Reverse juniper.\n' | rex-agents ask new:acme --headless --read-only - --json
rex-agents spawn acme --as @acme-test --read-only --json
printf 'Reverse juniper.\n' | rex-agents ask @acme-test --read-only - --json
printf 'Reverse repinuj.\n' | rex-agents ask @acme-test --read-only --no-wait - --json
```

Use the second pane request’s ID with `rex-agents wait REQUEST_ID --for 60 --json`. Expect two distinct IDs, the same block, and answers `repinuj` then `juniper`. Check the earlier ID with `rex-agents result REQUEST_ID --json`. After success, run `rex-agents close @acme-test` from the owner pane. If a paste is uncertain, leave it for inspection. Never retry by typing Enter.

The SDK exports `checkAdapterFile(path, env)` from `@diversio/rex-agents/sdk`. The CLI equivalent `adapters --check FILE` reads the file without executing its binary. Invalid files produce a nonzero exit and an error. A valid file may have `installed: false`. Read `warnings` and check that the selected binary supports every flag you declared. A JSON file configures commands that will run at launch, so review it like code.

| Symptom | What to check |
| --- | --- |
| Manifest skipped | Use a regular file with mode 0600. Check spelling against [the v1 fields](src/adapters/types.ts). IDs and aliases must be unique ignoring case. |
| Missing binary or wrong process | Use a bare executable name or absolute path. Point `envOverrideVar` at the name of an environment variable containing an absolute file path. For interpreters, specify `scriptPath` and test against a different script in the same directory. |
| Startup never becomes ready | Declare `osc7501AppNames` only for native status reporters. Inspect the actual empty editor and dialog, including blank terminal rows. |
| Existing pane refuses input | Confirm its current worktree, foreground process, bracketed paste and empty editor. Use a literal prefix without trailing spaces. A legacy `readyPromptRegex` only classifies readiness. Use a typed adapter for gutters, collapsed pastes or footers. |
| Delivered but still running | Resume the same ID. Local peers without private logs need the requested standalone BEGIN and END lines. Their replies have `screen_advisory` fidelity. Test long and clipped output. |
| Headless reply rejected | Prefer `stdin`. For `last_arg`, use at most one `{prompt}` placeholder and expect prompt text in process arguments. For `json_field`, return a JSON object with a nonempty string at the named top-level key and exit zero. |
| Unexpected permissions or model | Use one string per argument. Verify `readOnlyArgs` actually restricts both modes. Model and effort flags each take a separate argument. Pair `effortFlag` with the harness’s supported `effortLevels`. |

---

## Contribute a built-in TypeScript `HarnessAdapter`

### Step 1: Understand the `HarnessAdapter` Lifecycle

Implement `HarnessAdapter` in `src/adapters/<id>.ts`. The optional `defineHarnessAdapter` helper is available from the SDK. The core follows this sequence.

```text
Rex block snapshot (process + OSC 7501 + OSC 7577 + title)
  │
  ├─► 1. detectProcess(snapshot)
  │      Identifies whether this terminal pane is running your harness,
  │      walking both `foreground` and `ancestors[]` (so subprocesses like `git`
  │      don't hide a busy agent), and flagging `isRemoteSsh: true` if `ssh` is foreground.
  │
  ├─► 2. resolveBinary(env)
  │      Finds the executable path directly on disk without running an interactive shell
  │      (preventing user shell aliases like `alias pi='pnpm install'` from hijacking launches).
  │
  ├─► 3. resolveTranscript(snapshot, detected, opts)
  │      Maps the pane to its on-disk session log with an honest `confidence`:
  │      `"exact" | "inferred" | "none"` and `status: "ready" | "pending_first_turn" | "unavailable"`.
  │      CRITICAL: Never guess by `cwd + newest mtime` when multiple panes can share a directory!
  │
  ├─► 4. readTranscript(ref, { sinceCursor, requestId, maxTurns })
  │      Returns normalized `{ index, role: "user" | "assistant", text }` turns (omitting raw
  │      tool payloads and private reasoning blocks) plus `matchedReplyMarkdown` for `requestId`.
  │
  ├─► 5. classifyScreen(screenText, modes)
  │      Detects `"ready" | "working" | "dialog_blocked" | "unknown"` and whether the composer
  │      currently holds `hasUnsentDraft: true` so human drafts are never clobbered.
  │
  └─► 6. buildInteractiveLaunch(opts) & buildHeadlessExec(opts)
         Builds direct `argv` arrays (`--shell=none`) enforcing `permissionProfile: "read-only"`
         and `subagentPolicy: "forbid"` with real CLI flags wherever the harness supports them.
```

### Step 2: Reference Implementations to Model After

Pick the closest existing adapter in `src/adapters/`:
- **Self-reported OSC 7577 UUID + per-session JSONL:** `src/adapters/claude.ts`
- **Open-FD / TUI footer UUID + subagent-filtered rollout JSONL + streaming NDJSON headless:** `src/adapters/codex.ts`
- **Dual compact/full JSONL with field truncation + embedded server FD lookup:** `src/adapters/agy.ts`
- **Branching DAG (`parentId`) JSONL + semver standalone binary resolution:** `src/adapters/pi.ts`
- **Headless JSON stream + reply-file TUI contract (SQLite internal store):** `src/adapters/opencode.ts`
- **Non-OSC classic CLI with shared markdown history:** `src/adapters/aider.ts`

### Step 3: Non-Negotiable Adapter Safety Rules

1. **Zero runtime npm dependencies:** Use Node `>=20` standard library modules (`node:fs`, `node:path`, `node:crypto`, `node:child_process`) only.
2. **Be honest in `capabilities`:**
   - Set `enforcesReadOnlyFlags: true` **only** if `buildInteractiveLaunch` and `buildHeadlessExec` pass real CLI flags that disable file mutations and arbitrary shell writes. Never rely on prompt prose alone while claiming `"enforced"`.
   - Set `sameCwdDisambiguation: "exact"` **only** when two panes in the exact same directory are guaranteed to resolve to distinct transcripts (via PID open file descriptors, self-registered UUID, or OSC 7577 UUID).
3. **Never pass prompts or secrets via interactive `argv`:** Interactive `buildInteractiveLaunch` returns the command that boots the TUI to an idle prompt. `rex-agents` then sends a `block.event` paste to the session and block via JSON stdin (`rex api call block.event -`). Keep prompts out of `ps` and saved Rex resume records. Check the rendered editor before `rex send-key` Enter. Add synthetic coverage for collapsed pastes, draft text and dialogs when adding an editor format. A failed or uncertain submission must leave the pane available for inspection without automatic replay.
4. **Gate dangerous/bypass flags behind explicit `permissionProfile === "dangerous"`:** Never emit bypass flags (`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--yes-always`, etc.) in `"default"` or `"read-only"` profiles, and never inherit a parent pane's bypass flags automatically. Declare `capabilities.dangerousMode` honestly and resolve flags through `resolveDangerousModeFlags(...)` so users can override them via `REX_AGENTS_DANGEROUS_ARGS_<ID>` or `~/.config/rex-agents/config.json` if upstream CLIs change flag names.
5. **Synthetic test fixtures only:** Never commit real user session logs, company names, paths, or tokens in `tests/`.

### Check both directions

| Contract | Evidence to include |
| --- | --- |
| Identity | Matching and unrelated processes, wrappers, two peers in one directory and a replaced PID |
| Readiness | Empty editor, unsent draft, running tool, permission dialog and unknown screen |
| Input | Optional `readComposer(screen)` returns the current editor in `text` and surrounding UI in `outside`. Core rechecks identity and compares the paste twice. |
| Reply | Pass `draftScreenSample`, `blockedScreenSample` and a `reply` fixture with `requestId`, `sinceCursor` and `markdown` to `verifyAdapterConformance`. Verify an unrelated ID never matches. |
| Launch | Check interactive and headless help separately for model, effort, permission, session, input and output flags. Test unsupported combinations before launch. |
| Initiation | With shell or MCP access, ask a second harness and verify the recorded caller and target. Reverse direction and repeat in the same panes. |

After building, run `node scripts/live-roundtrip.mjs LEASE_A LEASE_B [LEASE_C ...]` from the owning Rex block in the peers’ directory. Supply only dedicated test leases you launched and authorized for shell use. This spends real model quota for every ordered pair. The script neither launches nor closes panes. It checks the nested request record and both block IDs, then stops on the first unverified result. Inspect that request with `rex-agents result` before continuing.

### Step 4: Register & Run the Conformance Suite

1. Export your adapter from `src/adapters/<id>.ts` and add it to `BUILTIN_ADAPTERS` in `src/adapters/registry.ts`.
2. Add a conformance + transcript fixture test in `tests/adapters.test.ts` calling `verifyAdapterConformance(yourAdapter, fixture)` from `../src/sdk.js`.
3. Update the capability table in `skills/rex-agents/references/adapters.md`.
4. From a checkout with a running Rex server, run the [complete gate](docs/quality/gates.md) with `./scripts/verify.sh`. For the offline subset run

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
node scripts/check-tarball.mjs
bash scripts/check-constraints.sh
```

All tests must pass cleanly on Node 20+ before opening a pull request.
