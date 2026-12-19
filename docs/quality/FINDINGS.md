# Rex pane delivery findings

## Pass 1 — Rex 1.0.1, API revision 31

| ID | Severity | Flow and evidence | Status | Rule |
| --- | --- | --- | --- | --- |
| D01 | Breaking | F009. A multiline stdin request on 8ad0649 exited 2 at Rex with an unknown flag in the executable regression. Reproduced on real Claude and Pi panes. | Fixed in 3115620 | PASTE-1 |
| D02 | Breaking | F004. The installed doctor returned success despite the unusable send command. The executable fixture now removes paste or targeted key support independently. | Fixed in 3115620 | PASTE-4 |
| D03 | Breaking | F009. An Antigravity follow-up with 13 logical lines showed a line-count badge. The first implementation only recognized the character count. Enter was withheld. | Fixed in 3115620 | PASTE-2 |
| D04 | Breaking | F007. Injecting a key failure after a live paste printed only the spawn result and exited 0. The same test now exits 1 with draft recovery instructions. | Fixed in 1bb5b65 | PASTE-3 |
| D05 | Breaking | F009. Quoting an approval label in an Antigravity question blocked delivery and then blocked follow-up from the history. Separate executable and previous-turn regressions distinguish the label from a new dialog. | Fixed in 5ce9500 | PASTE-2 |

Separate user-reported work outside delivery is tracked in #7 through #13. See [status](../STATUS.md).

## Pass 2 — repeat and interrupt

- F009 and F010. Injected an Enter failure on a real Claude paste and a concurrent edit on Pi. One paste in each pane, one failed key attempt on Claude, no key attempt on Pi. Both wait and result stayed failed. New asks refused the drafts. Existing drafts were also preserved on Codex and Antigravity.
- F012 and F014. All four CLI fanout workers completed and all four closed. A fresh Codex request and stdio MCP requests to Claude and a Pi/Antigravity fanout returned the expected answers and kept no panes.
- F007 and F009. One repeat stopped at Antigravity startup before delivery. The diagnostic did not retain the cause. The test closed the lease without confirming anything. A fresh full pass completed all eight turns and verified one intact matching user turn per request.

## Pass 3 — review and live verification

D06 (breaking, F009, PASTE-2). Comparing editor text after dropping all whitespace could submit a changed quoted string or indented block. The regression failed on 1693054. Commit 74e26fc preserves whitespace across visible rows and checks the editor gutter and wrapping. Snapshot 20261219T074026Z-705ffd87 passed all 41 tests, including two real turns on each installed harness.

## Pass 4 — editor boundaries and input files

- D07 (breaking, F009, PASTE-2). A Markdown quotation after a horizontal rule truncated the verified editor. Commit 5aa1424 checks frame width and prompt glyphs. A literal up arrow in a truncated tail also has a negative regression.
- D08 (breaking, F009, PASTE-1). A long expanded question lost its opening rows to the fixed capture size. Commit ce87c45 sizes both samples from the envelope.
- D09 (breaking, F009, PASTE-2). A long CRLF prompt file produced an unexpected paste count on Codex. Commit 0850c26 normalizes line endings. The same file and a quoted follow-up both completed on the live pane.
- D10 (non-breaking, F007). Failure-path cleanup and verification on adapters without structured turns are tracked in #15.

## Pass 5 — short requests

D11 (breaking, F009, PASTE-2). A short request on Pi stayed expanded and displayed a scroll count in the top editor border. Commit 8137c1a recognizes that border and supports soft wraps without a two-column gutter. The original one-line request passed on a fresh Pi pane. The live gate now includes a third, short turn on every installed harness. Trailing whitespace that cannot be verified remains a fail-closed follow-up in #15.

D12 (breaking, F009, PASTE-2). The new third turn exposed a second Pi rendering path in run 20261219T080945Z-6d66b87d. Pi reports UTF-16 units for its character badge. Commit 3559e9d verifies that count, including supplementary Unicode characters.
