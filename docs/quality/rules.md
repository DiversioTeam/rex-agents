# Pane delivery rules

The normal test step runs the synthetic regressions in `tests/rex-delivery.test.ts`. The executable fixture rejects unknown flags and records calls in a private temporary directory.

| Rule | Contract | Failure planted in the test |
| --- | --- | --- |
| PASTE-1 | Send one JSON paste on stdin to the discovered session and block. Use the selected server for every step. | Unsupported submit flag, long Unicode input, a partial first render, checks on argv and stdin |
| PASTE-2 | Verify the changed editor before Enter. Recheck process, scope, status, editor and dialogs. | Wrong count, stale paste, truncated text, concurrent edit, changed whitespace, quoted dialog labels, Markdown dividers, literal arrows, CRLF files and short wrapped questions |
| PASTE-3 | Preserve drafts, fail incomplete submissions and never replay automatically. | Existing draft, raw terminal, rejected paste, post-paste dialog or failed Enter, including spawn with an initial prompt |
| PASTE-4 | Doctor must detect missing paste or targeted key support without writing to a pane. | Reachable server missing paste and a CLI missing key targeting |

The [live gate](gates.md) checks the installed harnesses against the real server. Manual checks are in the [review checklist](review-checklist.md).
