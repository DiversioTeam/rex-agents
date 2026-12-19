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
