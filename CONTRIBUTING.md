# Contributing to `@diversio/rex-agents`

Thank you for helping expand cross-harness agent interoperability in Rex!

`@diversio/rex-agents` is architected around a **strictly pluggable `HarnessAdapter` boundary** (`src/adapters/types.ts` and `src/sdk.ts`) so adding a new coding agent CLI (such as **Gemini CLI**, **Goose**, **Crush**, **GitHub Copilot CLI**, **Amp**, or an internal company harness) never requires rewriting discovery, locking, leasing, wait-graph cycle checks, or secret redaction.

There are **two ways** to add a harness:
1. **Zero-Code Declarative JSON Adapter** (`~15 lines`, local `~/.config/rex-agents/adapters/<id>.json` — great for custom internal tools or quick prototyping).
2. **First-Class Built-In TypeScript `HarnessAdapter`** (`src/adapters/<id>.ts` + conformance test in `tests/adapters.test.ts` — recommended for open-source PRs when the harness has a structured session log or custom CLI flags).

---

## Path 1: Zero-Code Declarative JSON Adapter (No Fork Needed)

Create `~/.config/rex-agents/adapters/<id>.json` with `0600` permissions (`chmod 600` — group/world-writable manifests are skipped for security; example using a fictional `acme` CLI):

```json
{
  "schemaVersion": 1,
  "id": "acme",
  "displayName": "Acme CLI",
  "aliases": ["acme-agent"],
  "binaryNames": ["acme"],
  "envOverrideVar": "ACME_CLI_PATH",
  "osc7501AppNames": ["acme"],
  "interactiveArgs": ["session"],
  "readOnlyArgs": ["--read-only"],
  "dangerousArgs": ["--auto-approve"],
  "dangerousModeSummary": "Auto-approves tool calls via `--auto-approve`.",
  "headless": {
    "args": ["run", "--text", "{prompt}"],
    "promptMode": "last_arg",
    "outputFormat": "text"
  },
  "readyPromptRegex": "^\\s*acme>",
  "dialogBlockedRegex": "\\[y/n\\]|Allow tool",
  "supportsSubagents": false
}
```

Verify immediately with:
```bash
rex-agents adapters
rex-agents doctor
```

Because `rex-agents ask` includes a primary **reply-file drop contract** (`$XDG_STATE_HOME/rex-agents/replies/<request_id>.md` + sentinel), declarative adapters automatically support two-way `ask` and `fanout` even before a custom transcript parser exists!

---

## Path 2: Contributing a Built-In TypeScript `HarnessAdapter`

### Step 1: Understand the `HarnessAdapter` Lifecycle

Every built-in adapter lives in `src/adapters/<id>.ts` and implements `HarnessAdapter` via `defineHarnessAdapter` from `../sdk.js`:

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

### Step 4: Register & Run the Conformance Suite

1. Export your adapter from `src/adapters/<id>.ts` and add it to `BUILTIN_ADAPTERS` in `src/adapters/registry.ts`.
2. Add a conformance + transcript fixture test in `tests/adapters.test.ts` calling `verifyAdapterConformance(yourAdapter, fixture)` from `../src/sdk.js`.
3. Update the capability table in `skills/rex-agents/references/adapters.md`.
4. Run all checks locally:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
node scripts/check-tarball.mjs
bash scripts/check-constraints.sh
```

All tests must pass cleanly on Node 20+ before opening a pull request.
