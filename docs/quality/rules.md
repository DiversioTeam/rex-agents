# Pane delivery rules

The normal test step runs the synthetic regressions in `tests/rex-delivery.test.ts`. The executable fixture rejects unknown flags and records calls in a private temporary directory.

| Rule | Contract | Failure planted in the test |
| --- | --- | --- |
| PASTE-1 | Send one JSON paste on stdin to the discovered session and block. Use the selected server for every step. | Unsupported submit flag, long Unicode input, a partial first render, checks on argv and stdin |
| PASTE-2 | Verify the changed editor before Enter. Recheck process, scope, status, editor and dialogs. | Wrong count, stale paste, truncated text, concurrent edit, changed whitespace, quoted dialog labels, Markdown dividers, literal arrows, CRLF files and short wrapped questions |
| PASTE-3 | Preserve drafts, fail incomplete submissions and never replay automatically. | Existing draft, raw terminal, rejected paste, post-paste dialog or failed Enter, including spawn with an initial prompt |
| PASTE-4 | Doctor must detect missing paste or targeted key support without writing to a pane. | Reachable server missing paste and a CLI missing key targeting |

The [live gate](gates.md) checks the installed harnesses against the real server. Manual checks are in the [review checklist](review-checklist.md).

## Launch and peer checks

- CLI-1 checks offline command help, the manual and rejection of unknown options before dispatch.
- CLI-2 checks model and effort routing and rejects a mixed group before any worker starts.
- CLI-3 tests the output tool against parent paths, hard links, symlinks, directory replacement, disabled tools and permission conflicts.
- PEER-1 through PEER-5 cover empty replies, sibling worktree ownership, pending transcripts, blocked startup and early permission guidance in `peer-requests` and `orchestration`.
- RELEASE-1 and RELEASE-2 rehearse tagging and manual recovery, and exercise a simulated mismatch after publishing to an isolated Git remote.

## Peer conversations and documentation

| Rule | What must hold | Automated check and planted failure |
| --- | --- | --- |
| CLI-4 | An empty question cannot launch a worker or send policy prose alone. | launch-cli supplies blank stdin, text and file input to a marker executable. |
| TERM-1 | Help descriptions and built-in adapter fields fit narrow and wide terminals. | terminal invokes the compiled CLI at 39, 76, 144 and 192 columns with long flags. |
| TERM-2 | Command descriptions share one alignment column. | terminal mixes a wrapped doctor summary with the shorter hosts summary at 76 columns. |
| ADAPTER-1 | A manifest must describe a usable launch mode with unambiguous names and typed options. | manifest supplies invalid flag arrays, alias collisions, no interactive mode, an executable spy, a directory and writable JSON. |
| ADAPTER-2 | JSON outputs need an explicit nonempty answer and successful exit. | manifest feeds broken JSON, missing keys, blank answers and a nonzero exit. |
| ADAPTER-3 | Checking a linked installation must recognize the same file. | manifest checks both paths, then adds a different file with a duplicate ID. |
| SESSION-1 | Nested consultations must keep their recipient, depth, scope and read-only limits. | orchestration replaces the caller, raises depth, attempts a cycle and changes the pinned process. |
| SESSION-2 | Match an answer to its request and foreground process. | orchestration resumes 36 requests in reverse order, changes the PID and supplies incomplete and mismatched markers. |
| SESSION-3 | Losing the ledger or timing out cannot strand a queued request. | orchestration blocks the ledger directory with a file and reserves an earlier live edge. |
| SESSION-4 | Multiplexer focus cannot identify a receiver. | orchestration places an idle Codex report under a HERDR ancestor, including a renamed wrapper. |
| SESSION-5 | Batch reads and status events only accelerate discovery and waiting. | rex-delivery injects an unsupported batch, empty Lua arrays, unrelated events and split JSON. |
| DOC-1 | Public recordings show the expected results without private metadata, control payloads or clipping. | docs adds keyboard input, a private session marker and an oversized row to copies in memory. |
| DOC-2 | The inventory keeps unique stable IDs and covers the public commands. | docs deletes a command name and duplicates an existing feature ID. |
| SESSION-6 | Read an earlier complete answer even after the peer starts another turn. | orchestration shows a later approval, running turn, error and draft, then substitutes a PID, mismatched end marker or nested multiplexer. |
| PASTE-5 | A padded OpenCode viewport retains approval and busy states. | adapters appends 20 blank or 25 whitespace-only rows after each indicator. |
| SESSION-7 | A parent request fixes the repository for child delivery. | orchestration starts a child from another Git checkout and checks that no message is sent. |
| SESSION-8 | An empty depth setting uses the default limit of one. | orchestration exercises an empty variable, an attempted second level, zero, fractional, negative and malformed values. |

## Follow-up rehearsals

- RELEASE-3 starts with a transport clone missing the reviewed commit. The test removes the pull request fetch from the runbook in memory and requires verification to fail, then checks the tagged squash and a changed tree.
- RELEASE-4 verifies the formula on the default branch selected by the clone. The fixture uses both main and stable/tap and rolls back each remote after an apparently successful push.
- LIVE-4 supplies malformed close responses, missing block lists and transport failures during both cleanup phases. Uncertain cleanup stops only the anchor, keeps private recovery state and reports a generic hint.
- CLI-5 supplies blank values both ways and checks each combination of permission flags against the diagnostic before any launch.
- CLI-6 passes both advertised session spellings through the compiled spawn command, checks the selected window and rejects each spelling with a split.
- CLI-7 tests missing extension, MCP and tool controls plus a misleading --no-mcp-cache prefix against a launch marker and checks the exact exclusion list on both compatible Pi paths.
- PEER-2 also exercises a repeated @ prefix with mixed case, valid ownership and a stale lease.
- PEER-6 simulates a remote trust prompt with an apostrophe and space in the host. Both output formats must quote the cleanup target and omit local advice.
- PEER-7 supplies valid, missing, control-bearing, oversized, sensitive and wrong-type session IDs to failed headless asks and fanouts. Only safe IDs appear in text.
- PEER-8 in orchestration sends 2,000,000 bytes to two workers. One exits zero with a pending write while a descendant holds stdin open. It must report a delivery failure. The other must receive every byte and return success.
- PASTE-6 uses a quote followed by a named Aider prompt and a multiline draft. Bare and interleaved prompts still block delivery.
- PASTE-7 verifies the observed o3 footer and rejects changes to the chip, count, separator, model token or last prompt.
- SESSION-9 moves the original process into the ancestor list during a tool call and restores it. The same request ID returns the complete answer after restoration with exactly one delivery.
- SESSION-10 holds the graph lock with a live caller ahead of a second request. The second caller must observe its queue deadline. Only a locked check can prune a stale predecessor or permit delivery. The live demo also checks six distinct turns and an empty queue.
- CLI-8 registers two synthetic hooks with --cwd and -c, then reads both registrations and checks the saved working directory and silent stdout.
