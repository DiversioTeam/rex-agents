# Architecture Overview

## Main Components

- `src/rex/client.ts` — hardened `rex` CLI client (`CliRexClient` + injectable `RexClient` interface), Unix-socket sandbox error classification (`RexSandboxError`), stdin-piped prompt delivery, and `--shell=none` pane creation.
- `src/rex/osc.ts` — multi-record OSC 7501 (`program_status`) tree evaluator (`idle` / `done` / `working` / `blocked` / `error` + child background tasks) and OSC 7577 (`program_resume`) plain-SHA-256 encoder.
- `src/rex/state.ts` — `0700`/`0600` XDG state coordinator (`${XDG_STATE_HOME:-~/.local/state}/rex-agents`) owning session self-registration (`registry/`), atomic wait-for graph cycle detection (`wait-graph.json`), 3-way pane leases (`leases.json`), and durable request/reply ledgers (`requests/`, `replies/`).
- `src/adapters/*` & `src/sdk.ts` — pluggable `HarnessAdapter` implementations (`claude`, `codex`, `agy`, `pi`, `opencode`, `aider`, plus zero-code declarative JSON manifests in `~/.config/rex-agents/adapters/*.json`) and offline conformance helper `verifyAdapterConformance`.
- `src/core/*` — discovery (`discovery.ts`), zero-touch transcript peeking (`peek.ts`), two-way request orchestration (`ask.ts`), pane/headless launching & cleanup (`spawn.ts`, `fanout.ts`), and cross-harness global skill setup (`setup.ts`).
- `src/security/*` — git repository/worktree scope boundaries (`policy.ts`), terminal control stripping, secret redaction, and nonce-tagged `<peer_agent_response trusted="false">` framing (`redact.ts`).
- `src/pi-extension/index.ts` — singleton-guarded Pi interactive TUI hook registering exact `{blockId, pid, sessionId, transcriptPath}` records without touching `stdout`.

## Boundaries

- `src/adapters/*` must not perform direct Rex pane closes or bypass `src/rex/state.ts` locks/leases.
- `src/security/redact.ts` runs before any peer transcript excerpt or reply leaves `peek.ts`, `ask.ts`, or `spawn.ts`.
- External user adapters (`~/.config/rex-agents/adapters/*.json`) are declarative JSON only; `rex-agents` never auto-imports arbitrary code from environment variables or untrusted project directories.

## Main Flows

1. **Discovery (`list` / `resolveTargetPeer`):** `rex whoami` -> `listSessions` -> `inspectSession` -> `listBlocks` -> per-block `(process, program_status, program_resume_records, title)` -> adapter `detectProcess` & `resolveTranscript` -> repo-scope filter -> deterministic target resolution (exact `block_id` -> unique suffix -> unique tab label -> unique harness in scope; fails closed with `AmbiguousTargetError`).
2. **Two-Way Request (`ask` / `wait` / `result`):** check `REX_AGENTS_DEPTH` & `REX_AGENTS_CHAIN` -> reserve edge in `wait-graph.json` (DFS cycle check) -> wait per-target queue order -> verify 4-part Sendable Predicate -> snapshot transcript cursor -> paste one tagged request via JSON stdin -> verify the rendered editor and live target -> send Enter -> watch reply drop file (`replies/<id>.md` + sentinel) AND structured transcript + OSC 7501 quiescence -> redact & frame output.
3. **Parallel Fan-Out (`fanout`):** pre-journal leases -> open one unfocused `rex-fanout:<id>` window (`--focus=false`) and tile peers with `--shell=none` (or spawn detached POSIX process groups under `--headless` with scrubbed env vars) -> run `askPeer` concurrently -> auto-close clean ephemeral panes while preserving failed/blocked panes for diagnosis.

## Native Rex calls

Discovery uses a fixed `rex do` Lua script with session IDs supplied as JSON on stdin. It combines `session.view`, `session.list_blocks` and read-only `block.method` queries on one connection per session. A failed batch falls back to individual reads. The snapshot can race changes, so delivery rechecks the live process and scope independently. The terminal’s `pwd` is a last report and cannot establish current scope.

For local OSC peers, `rex events --session … --json` can wake a waiting caller on a matching `program_status_changed` event. A bounded timer covers missed events. Only the request ledger, transcript, reply file or marked answer can establish completion. The watcher closes on return. Screen-only adapters use polling. A complete request-specific answer from the original foreground process remains readable after a later turn starts. Sending a new question still requires a ready, empty editor.

## Pane delivery and recovery

After reserving the per-target queue, `askPeer` checks the live harness, repository scope, terminal modes, status and draft. `CliRexClient.submitText` takes a block ID, text and a delivery context containing the session ID and a confirmation callback. It sends one `block.event` paste on the selected server. The caller awaits completion before recording delivery.

Rex acknowledges the event before the harness necessarily renders it. `src/core/paste.ts` polls the editor for up to two seconds. It checks the displayed question, a scrolled suffix containing the request ID, or a recognized collapsed paste with the expected count. The final safety check must see the same editor before Enter. The operations are separate, so a last-moment concurrent edit is still possible.

On failure the ledger records `failed` with no delivery timestamp. Neither `wait` nor `result` replays input. If Enter failed or was withheld, inspect the draft and the conversation before deciding whether to issue another request.
