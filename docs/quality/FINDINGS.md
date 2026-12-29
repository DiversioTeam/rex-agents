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

## Peer conversations, pass 1

| ID | Severity and flow | Reproduction or evidence | Resolution | Guard |
| --- | --- | --- | --- | --- |
| P01 | Breaking, F021 | Load an adapter with malformed read-only arguments or use a directory as its executable. Return broken JSON from a one-shot peer. | Fixed in 4126bc1 | ADAPTER-1, ADAPTER-2 |
| P02 | Breaking, F009 | Change an editor after paste, or show a partial editor in a custom harness. Verify that no Enter follows an unverified paste. | Fixed in 6822ffd | PASTE-2 |
| P03 | Breaking, F018–F020 | Replace a foreground process while waiting, fail a ledger write after reserving a slot, or report an idle editor under a nested multiplexer. See the orchestration tests. | Fixed in 79d239f | SESSION-1 through SESSION-4 |
| P04 | Breaking, F021 | Pipe empty stdin into `ask new:rex-demo --headless -`. The peer answered the permission instructions. A marker executable confirmed that the CLI launched a process. | Fixed in 2b66fdd | CLI-4 |
| P05 | Breaking, F021 | Symlink a manifest into the adapter directory and check its original path. The checker reported a collision with itself. | Fixed in f7b962e | ADAPTER-3 |
| P06 | Presentation, command help | Compare `--help`, `ask --help` and `adapters` at 39 columns. Capability fields and descriptions ran across several rows. | Addressed in f1c1065 as part of terminal layout work | TERM-1 |

The batch reader and status watcher in f29de2f have failure fixtures for old servers and interrupted event streams (SESSION-5). The real HERDR test confirmed a caller can use explicit paths to reach a separate Rex peer. An outer terminal cannot safely select an inner receiver.

## Peer conversations, pass 2

P07 (presentation, command help, TERM-2). At 76 columns the wrapped doctor summary started at offset 32 and the hosts summary at 20. The failing alignment assertion recorded `32 !== 20`. Fixed in cb56308.

The six-caller test in a5b85e3 checks all answers, turn numbers and the queue after the last reply. Recording and inventory tests in bbc163d reject corrupt example data, including an input event, a private marker, an oversized row, a missing command and a duplicate feature ID (DOC-1, DOC-2).

## Peer conversations, pass 3

Recaptured top-level and ask help, adapter output, missing binary warnings, empty lease and alias lists, MCP configuration and invalid model and request ID errors at 39, 76, 144 and 192 columns. Compared all four README recordings with their text examples. No new findings on these surfaces. Shell commands remain copyable and wrap in the terminal. See the [status](../STATUS.md) for live coverage and the PR checks for the exact snapshot.

## PR #31, pass 1

P08 (breaking, F020, SESSION-6). Start an OpenCode request with `--no-wait`, leave its complete marked answer visible, then report a later approval. The first regression run returned `blocked` instead of `completed`. Fixed in 86661b1. The related suites passed 47 tests, including changed PID, incomplete answer, nested terminal and later draft cases.

## PR #31, pass 2

| ID | Severity and flow | Evidence | Resolution | Guard |
| --- | --- | --- | --- | --- |
| P09 | Breaking, F018 | A nested CLI launched in another Git checkout could send a child question there. The original test reported a missing rejection. | Fixed in b2ca91d | SESSION-7 |
| P10 | Breaking, F009 | Append 20 blank lines below an OpenCode approval. The classifier returned ready. | Fixed in 10b65ff | PASTE-5 |
| P11 | Breaking, F018 | An empty max depth variable rejected a top-level request accepted on main. | Fixed in ff39e18 | SESSION-8 |
| P12 | Non-breaking, F009 and F020 | A blockquote above an Aider prompt, a different Codex model footer or a later tool in the foreground can withhold delivery or delay recovery. | Deferred to [#32](https://github.com/DiversioTeam/rex-agents/issues/32) pending terminal evidence | PASTE-2, SESSION-6 |

SESSION-6 also exercises an OSC error on a later turn. A complete earlier reply still wins when the original process owns the foreground.

## Open issues, pass 1

| ID | Severity and flow | Reproduction | Resolution | Guard |
| --- | --- | --- | --- | --- |
| I01 | Breaking, F026 | The test tap accepted a push to stable/tap, then verification fetched a missing main. A fresh squash clone also proved the PR ref must be fetched. | 5605350 | RELEASE-3, RELEASE-4 |
| I02 | Breaking, F027 | A disconnected close returned an error object. Both cleanup paths could read arrays from it and raise TypeError. | 861a219 | LIVE-4 |
| I03 | Diagnostic, F016 | A separate empty mode reached the launcher. Two permission flags produced an error naming a third. | c81c787 | CLI-5 |
| I04 | Breaking, F007 | Spawn help advertised -s but the command rejected it. | b66c927 | CLI-6 |
| I05 | Compatibility, F017 | Scoped Pi with explicit subagent exclusion emitted subagent twice. | 94bcd13 | CLI-7 |
| I06 | Breaking, F006 | A mixed-case triple-@ alias failed discovery for an otherwise valid sibling lease. | 7c48301 | PEER-2 |
| I07 | Diagnostic, F007 and F011 | Headless text omitted the session ID. Remote trust advice already quoted the host correctly, now covered in both formats. | 93d3b46 | PEER-6, PEER-7 |
| I08 | Breaking, F009 | An adjacent blockquote appeared as a draft in a named Aider prompt. | f781c80 | PASTE-6 |
| I09 | Breaking, F009 | A captured wide Codex editor with an o3 footer failed verification despite the exact paste count. | 73ad6ca | PASTE-7 |
| I10 | Safety check, F020 | A later tool held the foreground with the original peer in its ancestry. Ancestor identity alone cannot verify who drew the answer. Retained the foreground check and verified recovery after restoration. | d2b314a | SESSION-9 |

## Open issues, pass 2

I11 (breaking, F017, CLI-7). Substituting `--no-mcp-cache` for `--no-mcp` in the compatibility fixture still launched a scoped worker. Exact option checks in 7efd6d4 prevented the marker file from appearing. The installed Pi 1.10.0 probe still passed.

## Open issues, pass 3

Replayed the Aider and Codex terminal captures through the built adapters and reran the CLI suite. The named and bare Aider drafts were verified separately. The private Rex test kept the same request ID while a child process was in front and returned exactly one answer after it exited. No further findings on those paths. See [status](../STATUS.md) for fixture boundaries.

## PR #33, pass 1

I12 (breaking, F015, CLI-8). A hook using the advertised `register-session -c DIR` returned exit 1 with an unsupported flag error. Fixed in c3dd0ab. The regression reads both registrations and verifies the requested directory.

I13 (non-breaking, F009, PASTE-6). A bare quote separator above a named Aider prompt keeps delivery paused. The renderer and trimming behavior need more evidence to separate this from a bare-mode continuation. Tracked in [#34](https://github.com/DiversioTeam/rex-agents/issues/34).

## PR #33, pass 2

I14 (breaking, F011, PEER-8). [Ubuntu Node 24](https://github.com/DiversioTeam/rex-agents/actions/runs/51732446793/job/159924384024) reported success for an early exit with 2,000,000 prompt bytes offered. Reproduced locally by keeping the read end open in a descendant after exit. The worker closed before the pipe error arrived. Fixed in f2e22c3. Both the original and new cases passed twelve consecutive runs, then all twenty orchestration tests passed.

## PR #33, pass 3

I15 (breaking, F009, SESSION-10). Live run 20261225T053636Z-0c2445e7 failed one of six simultaneous requests with a five-second graph mutex timeout. The regression held the lock with a live request ahead of a second caller. The second caller hit the same mutex timeout instead of observing its queue deadline. Fixed in 975b194. Waiting on a live predecessor now uses an atomic snapshot. Granting a turn and pruning stale edges still require the lock. All 28 related tests passed, including the six-caller demo.

## Accounts, pass 1 (2026-12-25)

Other eyes on `740102d`, with invented homes and invented sign-ins: two code reviewers from different model families, one tester who ran the commands, three first-time users. Both reviewers said not to merge. A second model family declined the tester's brief, so one family tested by hand.

| ID | Severity | What was wrong | Who found it | Fixed in | Guarded by |
| --- | --- | --- | --- | --- | --- |
| A01 | Breaking | A pane ignored the account the caller's shell was on and started wherever the Rex server was started, while `account` in that shell said otherwise. | Both reviewers | 98742f8 | "a shell that was moved to an account starts its peers there, with the same check" |
| A02 | Breaking | A key or token in the shell outranks the sign-in at both providers. A peer on a named account kept it, and `account` said "signed in". | Both reviewers, tester | 98742f8 | "a key in the shell never takes the place of the account that was named" |
| A03 | Breaking | Running `account add` again recorded whoever was signed in by then, and reset the label. | Both reviewers, tester | 98742f8 | "adding a name again never records a sign-in that changed" |
| A04 | Breaking | `acct use --help` sent the help text through the shell. Its first line ends in `rm NAME]`, and a file of that name was deleted. `--json` output was run too. | Reviewer, tester (ran it) | 98742f8 | "the switch function runs only lines that switch, and survives any folder name" |
| A05 | Breaking | A fanout started one harness before finding the wrong sign-in on another. | Reviewer | 98742f8 | "a fanout starts nobody when one harness has the wrong sign-in" |
| A06 | Hurts | The sign-in was not checked again before a prompt went to a running peer. | Both reviewers | 98742f8 | "a prompt is held back when the sign-in changed after the peer started" |
| A07 | Hurts | A conversation was looked for by an account name that can be forgotten or given to another folder while the peer runs. | Both reviewers | 98742f8 | The running program's own folder is used; covered by the existing process test only |
| A08 | Hurts | Any text in a sign-in file's number field, an address for one, was recorded and shown. A note written by hand reached the screen unchecked. Labels took unseen characters and a wide "at" sign. | Reviewer, tester | 98742f8 | "only a provider's number is recorded and shown, whatever the files hold", "a name every object has is a name like any other, and odd labels are refused" |
| A09 | Hurts | Two account commands at once: both said they succeeded, one change was lost in 6 of 20 rounds. | Tester (ran it) | 98742f8 | "two commands at once both keep what they changed" |
| A10 | Hurts | `rm --harness codex` forgot the whole account. Other options were ignored the same way. | Tester (ran it) | 98742f8 | "which reads the file the harness would read, and says when a shell is on folders without a name" |
| A11 | Hurts | A note that is a link was replaced by an ordinary file. A link in place of an account's folder had its target's permissions changed. | Tester, reviewer | 98742f8 | "a note that is a link is written where it points, and the link stays", "a link in place of an account's folder or sign-in is refused" |
| A12 | Minor | `account add constructor` crashed, and `rm constructor` forgot a name that never existed. | Tester (ran it) | 98742f8 | "a name every object has is a name like any other, and odd labels are refused" |
| A13 | Minor | With the variable naming the usual folder, the file beside the folder was checked instead of the one inside it. | Tester | 98742f8 | "which reads the file the harness would read, …" |
| A14 | Minor | Words: the help did not say what `list` shows or how to load `acct`; "ANOTHER SIGN-IN (no name)" said neither what it means nor what to do; `list` exited 1 without saying why; "No accounts are named yet" when some were; a note that can't be read was called damaged; `adopt` with nobody signed in said nothing and exited 0. | Three first-time users, tester | 98742f8 | "the screens say what is wrong and what to do about it" |
| A15 | Minor | Moving a shell to an account without a folder for one harness left that harness on the old account without a word. | Reviewer, tester | 98742f8 | "a switch says which harness it leaves on another account" |

### Left open, on purpose

- The number recorded is the organization's on Claude and the workspace's on Codex, so two people in one of those look the same. rextop reads the same note and computes the same number, so a number for the person needs a new version of the note in both tools. Said in the README, the help and the skill.
- Pi doesn't say who is signed in. Its launch on a named account says so on stderr and is not refused.
- A folder can change in the moment between the check and the start. The promise is "checked at the start and again before each prompt", not more.
- Folders are printed on the user's own screen and in `--json`. They are needed to sign in. Addresses, names and tokens are not.
- Where the system doesn't show a process's environment (macOS), a peer that a person started by hand on another account is still read from the caller's folder.
- Not confirmed by anybody: that Claude's recorded number always matches the credential it uses, and that a pane resumed after a Rex restart keeps its account's folder.

## Accounts, pass 2 (2026-12-25)

Two reviewers from different model families read `98742f8`. Both said not to merge.

| ID | Severity | What was wrong | Who found it | Fixed in | Guarded by |
| --- | --- | --- | --- | --- | --- |
| A16 | Breaking | A note that could not be read or parsed switched the checks off silently: the shell had no account, the pane lost its folder, a prompt was not checked. | Both reviewers | d8afd38 | "a note that is there and can't be understood stops a launch instead of switching the check off" |
| A17 | Breaking | My own cleaning of the note read a damaged folder entry as the usual folder, which is another account, and the next write deleted everything it had not understood. | Both reviewers | d8afd38 | "only a provider's number is recorded and shown, whatever the files hold" |
| A18 | Breaking | `account add company --usual`, the command the tool itself suggests, named harnesses nobody was signed in to. Every launch there was then refused, also for somebody who uses that harness with a key. | Reviewer | d8afd38 | "naming the usual sign-ins never holds a harness to a sign-in that isn't there" |
| A19 | Breaking | The lock I added could spin for ever on a folder that can't be written, and could be taken from a program that was only slow, which then overwrote the newer change and removed its successor's lock. | Both reviewers | d8afd38 | "the lock is never taken from a program that still runs, and never waits for ever" |
| A20 | Breaking | A running peer was checked against what its account's name meant today, and only before the wait for its turn, which can be minutes. | Both reviewers | d8afd38 | "a prompt is held back when the sign-in changed after the peer started"; the two checks inside `askPeer` are not run by a test |
| A21 | Hurts | With `CLAUDE_CONFIG_DIR` naming the usual folder, the screen read one sign-in and the launch checked another and cleared the variable. | Both reviewers | d8afd38 | "which reads the file the harness would read, and says when a shell is on folders without a name" |
| A22 | Hurts | This machine reached by its own host label skipped the account check, the key removal and the lease. | Both reviewers | d8afd38 | "the command a pane is opened with carries the account, and a wrong sign-in opens no pane" |
| A23 | Hurts | A fanout without `--account` checked nobody up front. | Both reviewers | d8afd38 | "a fanout from a shell on a named account checks everybody first, without --account" |
| A24 | Hurts | A string with the shape of a key passed as a provider's number. Labels that look empty were accepted. | Both reviewers | d8afd38 | "only a provider's number is recorded and shown, whatever the files hold" |
| A25 | Minor | Newer provider switches (`CLAUDE_CODE_USE_MANTLE` and others) were not on the list. | Reviewer | d8afd38 | Any `CLAUDE_CODE_USE_…` set in the shell is treated the same; not tested by name |
| A26 | Minor | No test went through the pane-opening code, and one compared a value with itself. | Both reviewers | d8afd38 | "the command a pane is opened with carries the account, and a wrong sign-in opens no pane" |

### Left open after pass 2

- The usual folders and their sign-in files may be links, and are followed. Many people keep them that way; refusing would break them.
- When the Rex server runs with another home folder than the caller, a pane on the usual account uses the server's.
- `rex-agents wait` after a restart and the polling for an unleased peer on macOS read from the caller's folder.
- The checks inside `askPeer` (before the paste and before Enter) are covered only through `recheckAccount` itself.

## Accounts, pass 3 (2026-12-25), the last of this run

Two reviewers from different model families read `d8afd38`. Both said not to merge, and agreed on the first three.

| ID | Severity | What was wrong | Who found it | Fixed in | Guarded by |
| --- | --- | --- | --- | --- | --- |
| A27 | Breaking | The check before a prompt ended when the peer's lease ran out, four hours after its start. | Both reviewers | be53966 | "what a peer was started with outlives its lease, and two waiters can't both take an abandoned lock" |
| A28 | Breaking | "Can't tell who is signed in" (a link where the sign-in belongs, a file that can't be understood, a number that doesn't look like one) counted as "nobody is signed in", so a launch from a shell on that account went ahead unchecked. | Both reviewers | be53966 | "a link in place of an account's folder or sign-in is refused" |
| A29 | Breaking | A note that exists and can't be reached (a link whose end is missing, a folder that may not be entered) counted as no note. | Both reviewers | be53966 | "a note that is there and can't be reached is not the same as no note" |
| A30 | Hurts | Two commands waiting on the same abandoned lock could both take it. | Both reviewers | be53966 | same test as A27 |
| A31 | Hurts | A folder that was never recorded could still refuse a launch that used a key, when another named sign-in was in it. | Reviewer | be53966 | "a folder nobody recorded holds a launch to nothing, whoever is signed in there" |
| A32 | Minor | An entry spelled `__proto__` in the note was dropped on write. More token shapes passed as a provider's number. A profile naming Claude's usual folder by its path was read as the usual account. | Both reviewers | be53966 | "a name spelled like something every object has survives in the note"; the other two only by the tests above |

### Left open after pass 3

- A lease on the usual folder remembers "the usual folder", not its path. Asked from another home folder with the same state folder, the check looks at that other home.
- A hand-written profile that was not understood is replaced when `account add` is run for the same name and harness. A known harness whose value is not an object is dropped on write.
- `account add company --usual` for a name that already exists still names Pi when nobody is signed in anywhere.
- No test delivers a prompt through `askPeer` with a changed sign-in: the pieces are tested, the joined path is not.
- The longer list in "Left open after pass 2" still stands.

### Not reviewed

- `be53966`, the answer to pass 3, was read by nobody but its author. Three passes were the limit of this run.
- Nothing was tried against a real sign-in: every check used invented files, and no pane was opened in a real Rex with a named account.
- The first-time users and the tester saw `740102d` only. The words on screen changed since.

## Accounts, run 2, pass 1 (2026-12-25)

Two reviewers from different model families and a tester on `be53966`, and three first-time users in fresh invented homes. Both reviewers said not to merge, and one named what the others' findings had in common: where the tool lost the means to tell whose sign-in it was looking at, it let the work go on. All three first-time users finished.

| ID | Severity | What was wrong | Who found it | Fixed in | Guarded by |
| --- | --- | --- | --- | --- | --- |
| A33 | Breaking | A settings folder that is a link to nowhere, a record of peers that can't be read, a record in the note that my own stricter check no longer accepted: each switched a check off instead of refusing. | Both reviewers | cb95870 | "where the note can't be, nobody is asked anything; where it can't be reached, that is said", "what was recorded and can't be used is neither trusted nor thrown away", "a record of peers that can't be read is not the same as no record" |
| A34 | Breaking | At Claude the credential itself is in another file of the folder, which was not looked at. A folder that may not be entered read as "not signed in". | Reviewer, tester | cb95870 | "a sign-in that can't be reached is not nobody, also at Claude and through links" |
| A35 | Breaking | The screen said "ANOTHER SIGN-IN… Nothing starts there" for a folder nobody had recorded, and a launch from that shell started. | Reviewer | cb95870 | "what the screen says starts nothing, starts nothing" |
| A36 | Breaking | `account add` wrote over an entry it had not understood, and over a record whose account was gone from the note. A list where names belong was rewritten into something else. | Tester (ran it), reviewer | cb95870 | "what was recorded and can't be used is neither trusted nor thrown away" |
| A37 | Hurts | A path that can hold no note (`XDG_CONFIG_HOME=/dev/null`) stopped every launch, also for people who never named an account. A pane's command changed for them when their shell had the folder variable set. | Both reviewers | cb95870 | "where the note can't be, …", "what the screen says starts nothing, starts nothing" |
| A38 | Hurts | An abandoned lock without an owner could be taken by two waiters, and a lock could be removed after its owner had finished and another command taken the place. | Both reviewers | cb95870 | The lock is looked at once and removed only if it is still that one; no test forces the interleaving |
| A39 | Hurts | The name of the shell's account and what that name held came from two readings of the note. A live lease's check was dropped when the process number differed. | Both reviewers | cb95870 | One reading; a live lease always counts. Not forced by a test |
| A40 | Hurts | `acct use --harness claude personal` printed the lines, moved nothing and said it succeeded. `account rm personal codex` forgot all of it. A folder reached through a link was "no name". Claude's federation variables were not named. | Tester (ran it) | cb95870 | "the switch takes its options in any order, and works in a strict shell", "the commands say all of it, and take only what they are given", "a sign-in that can't be reached…", "what the screen says starts nothing…" |
| A41 | Minor | Words: a switch that could not happen named only the first harness and said "Nothing was started"; the advice sent people to `adopt` where it refuses; the list did not name a key in the shell; `account` looked all clear while another name was broken; the help did not say Pi is named along. | Three first-time users, tester | cb95870 | "the commands say all of it, and take only what they are given" |
| A42 | Minor | No test sent a prompt through the ask path. | Both reviewers, three rounds running | cb95870 | ACCT-1 in `tests/orchestration.test.ts` |

### Left open after run 2, pass 1

- The checks before the paste and before Enter are in the pane check that ACCT-1 passes through, but no test changes the sign-in between the two.
- An account's name can still be anything that fits the pattern and is not shaped like a key.
- A large number written by hand in a field this version doesn't know loses digits when the note is rewritten.
- The longer lists above still stand.

### Not reviewed

- `cb95870` was read by nobody but its author.
- Nothing was tried against a real sign-in.

## Accounts, run 2, pass 2 (2026-12-25)

Two reviewers from different model families and a tester on `cb95870`, three first-time users on its build (all three finished, none with a wrong turn). Both reviewers: narrower than before, not finished, and the cause is the same one in new places. Helpers were started without the shell's secret-named variables from this pass on.

| ID | Severity | What was wrong | Who found it | Fixed in | Guarded by |
| --- | --- | --- | --- | --- | --- |
| A43 | Breaking | An entry of the note that was not understood (a folder written with a tilde, a record whose account is gone, a list where names belong) read as "this shell is on no named account", so a launch went on unchecked and `acct use` moved half a shell. | Both reviewers, tester (ran it) | 1b1cbcb | "what the note says and isn't understood is never read as nobody or no name" |
| A44 | Breaking | A key in the caller's shell excused a pane launch that never gets the key, so it ran on the other sign-in in that folder. | Both reviewers | 1b1cbcb | "a key excuses a launch only where the key gets there" |
| A45 | Breaking | A recorded account whose folder now held a key login, or a credential without its record, counted as "nobody". | Both reviewers | 1b1cbcb | "a link in place of an account's folder or sign-in is refused" |
| A46 | Breaking | My comparison of start times, added in the last pass, dropped the check when the asking shell had another time zone. | Reviewer | 1b1cbcb | ACCT-1 (process number only); the time zone case is not forced |
| A47 | Hurts | Comparing real paths could pick the other of two names that lead to one place. A second name could be recorded for a sign-in whose first entry was damaged. | Both reviewers, tester | 1b1cbcb | "two names for one place, a peer's record without its number, and a folder that isn't one" |
| A48 | Hurts | A damaged record of peers was written over by the next spawn, and stopped people who never named an account. | Both reviewers | 1b1cbcb | The store is put aside; refusal only for named accounts. Not forced by a test |
| A49 | Hurts | Text where an account belongs was rewritten on an unrelated change. A broken link gave a raw error. Pi's folder could be missing or a file and the switch said nothing. | Tester (ran it), reviewer | 1b1cbcb | "what the note says and isn't understood…", "two names for one place…" |
| A50 | Minor | Words: with the note damaged the screens said "No accounts are named yet"; a folder without a name did not say which named sign-in was in it; the advice for "can't tell" did not mention adopt; three more variables were not named. | Tester | 1b1cbcb | "what the note says and isn't understood…", "two names for one place…" |

### Left open after run 2, pass 2

- A sign-in file or folder in the usual places may be a link, and so may the folder that holds all account folders. Both are followed.
- A lease on the usual folder remembers "usual", not a path.
- A number written by hand in a field this version doesn't know can lose digits when the note is rewritten.
- A key set in Claude's own settings file is not looked at.
- The checks before the paste and before Enter are not separately forced by a test, nor are the lock's interleavings.

### Not reviewed

- `1b1cbcb` was read by nobody but its author. The gate passed on it.
- Nothing was tried against a real sign-in.

## Accounts, run 2, pass 3 (2026-12-25), the last of this run

Two reviewers from different model families and a tester on `1b1cbcb`, two first-time users on its build (both finished without a wrong turn). The tester: "the main protections held: a folder with somebody else signed in was refused every time, and no commands run at once lost a change." Both reviewers: don't merge. One: "the triggers are narrower, but the consequences aren't… the patches are now creating findings themselves." Nothing was changed after this pass: more patches of the same kind are not the answer.

### Open, found in this pass

| ID | Severity | What is wrong | Who found it |
| --- | --- | --- | --- |
| A51 | Breaking | A recorded account whose sign-in is gone from its file (Codex keeps it in the system keyring, or signs in with a personal access token) counts as "nobody", and a launch from that shell goes on. | Reviewer (ran it) |
| A52 | Breaking | `OPENAI_API_KEY` in the shell excuses a Codex launch, and Codex reads only `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` from the environment. | Reviewer (from Codex's source) |
| A53 | Breaking | An ordinary ChatGPT sign-in whose file also holds a key (`auth_mode: "chatgpt"`) is "can't tell who" and is refused with no way out. New in `1b1cbcb`. | Reviewer (ran it) |
| A54 | Breaking | The check before a prompt is skipped when the peer's record has no process number, and after a damaged record of peers was put aside by an unrelated spawn. | Both reviewers |
| A55 | Hurts | `account add NAME` writes over text kept under that name in `accounts`. | Both reviewers |
| A56 | Hurts | Any `.credentials.json` counts as a Claude sign-in, also one that holds something else. New in `1b1cbcb`. | Reviewer |
| A57 | Hurts | Two names can hold one sign-in when the note was edited by hand, and every screen calls both fine. | Tester (ran it) |
| A58 | Minor | The fake Rex in the tests ignores the callback before Enter, so no test shows that the last check protects it. | Reviewer |

### What both reviewers proposed instead of more patches

One function decides every launch, from one reading of the note, and returns one of a few answers that can't be mistaken for each other:

1. **Not in use:** the note says nothing about this harness. The command stays as it always was.
2. **Proven:** the folder has one name and the sign-in's number is the recorded one. Start there, without keys, and keep what was checked with the peer.
3. **Key:** a key that this harness really reads reaches this peer.
4. **Refused:** everything else, with the reason: signed out, never recorded, not understood, two names for one place.

The screens, `acct use`, pane launches, headless launches and fanout all use that one function, and a launch needs one of the first three answers to start. Today "nothing to say" and "can't tell" are both `undefined` in several places, and most findings of the last three passes went through one of those. What a running peer was started with is kept apart from the lease that runs out, and a record that is lost stays distinguishable from a peer that never had one.

What it costs: a shell on a named account that is signed out or was never recorded is refused, so it needs an explicit way to say "start here anyway". What it doesn't solve: reading each harness's sign-in files correctly. That needs one small table per harness taken from its source, tested with every kind of login, or asking the harness itself who is signed in.

## Accounts, the rebuild (2026-12-25)

The owner agreed to the rebuild. `4ff7d4b` replaces the separate decisions with one function, `decideLaunch`, that answers every new peer with exactly one of: not in use, proven, key, no name, as it is, refused. What it closes from the last pass:

| ID | How |
| --- | --- |
| A51 | A recorded account whose sign-in is not in its file is not proven, so it is refused unless a key that arrives stands in or `--as-is` is passed. |
| A52 | A key counts only if the harness reads it and it reaches the peer. `OPENAI_API_KEY` is neither for Codex. |
| A53 | Codex's `auth_mode` decides how its file is read: a ChatGPT sign-in that also stores a key counts by its tokens. |
| A54 | What a pane's peer was started with is a file of its own for each pane. No process number in it still counts; a file that can't be read holds the prompt back; nothing that happens to the leases can lose it. |
| A55 | `account add NAME` refuses when the note has something under that name it didn't understand. |
| A56 | Only a Claude sign-in in `.credentials.json` counts as one. |
| A57 | Two names with the same recorded number are both "can't tell who". |

Each has a test that was seen to fail with its rule switched off: "every launch gets exactly one answer…", "how each harness signs in is read from its own files…", "two names for one sign-in are not both fine…", "the account screen says what a peer started from this shell would do", "a pane's record of what it was started with is written before anything is sent to it", and ACCT-1.

What the rebuild costs, as the owner was told: a shell on a named account that is signed out or was never recorded no longer starts a peer by itself. `--as-is` does, and says that nothing was checked. Accounts that sign in with a key or keep their sign-in in a keyring need it every time.

Still open: A58 (the fake Rex in the tests ignores the callback before Enter), and the documented limits in the README.

### Review of the rebuild

Two reviewers from different model families read `4ff7d4b`. One: "At launch, yes", the class is gone; it remained before a prompt, and "under proven: the answer is only as good as the sign-in files it reads". The other: "it moved". Neither would merge yet. Fixed in the commit after `d406e2c`:

| ID | What was wrong | Who found it | Guarded by |
| --- | --- | --- | --- |
| A59 | After a restart in the same pane the program has another process number, and the prompt check was skipped. | Reviewer | "what the reviewers of the rebuild found stays found" (`stillThatPeer`) |
| A60 | `--as-is` lost to a key in the shell: the peer used the key and never said that nothing was checked. | Both reviewers | "every launch gets exactly one answer…" |
| A61 | A pane's record was cleared away after sixty days whether or not its program still ran, and a record folder that may not be entered read as "no record". | Both reviewers | "what the reviewers of the rebuild found stays found" |
| A62 | Two profiles written with one folder gave the first of them, and `--as-is` lifted both that doubt and a note that isn't understood. | Reviewer | same test |
| A63 | A pane on the usual account used the usual folder of the Rex server's home, not the caller's. | Reviewer | same test (`HOME=` in the pane's command) |
| A64 | A folder written relative to the shell's directory meant another place when the peer started elsewhere. | Reviewer | same test |
| A65 | Claude: an older `.config.json` in the folder was not read, and the usual folder's two files could name two accounts for its one credential. `CLAUDE_SECURESTORAGE_CONFIG_DIR` was not taken away from a proven peer. | Reviewer | same test; the variable only by the list |

One more read of that commit, by one model family only (the other was past the share of its weekly allowance that the delegating guide allows): three blockers, all fixed in the commit after it.

| ID | What was wrong | Guarded by |
| --- | --- | --- |
| A66 | My fix for A63 put `HOME=…` before `-u` in the pane's command. `env` takes an option after an assignment for the program to run, so a pane on the usual account did not start at all (exit 127). My test had only looked for the words. | "what the reviewers of the rebuild found stays found" now runs the command and reads what the program finds |
| A67 | A pane's record was cleared away a day after its first program ended, though a restarted program in that pane is still held to it. | Each prompt renews the record and notes the program that runs there; cleared only after two months without a prompt and with that program gone. Same test, and ACCT-1 |
| A68 | A restarted program's folder written relative to its own directory was resolved against the asking shell's. | Same test (a child process with a relative folder) |

Left open from that review, on purpose:

- A pane on a folder without a name gets whatever key the Rex server itself was started with. The screen can't know that server's environment.
- The checks before the paste and before Enter are still not forced by a test (A58).
- What Claude and Codex really do with each file was read from their documentation and from one installed version, not tried with a real sign-in.

### Verdict

NOT READY YET, and close. Six rounds found ways for work to land on another plan than the one named or shown. The rebuild removes the place that fault lived in at launch, by both reviewers' reading of it. What was found after it is fixed, with tests; the last commit was read by nobody but its author. A66 is the reminder of why that matters: a fix of mine broke the most ordinary launch, and only a reviewer who ran the command saw it. Before anything is merged or released: one more read by two families, and one try with real sign-ins and a real pane on a machine whose owner agreed. Until then the branch stays local.

## Sharing, the move and the self-move (2026-12-25, evening)

The owner asked that account folders share settings, skills and conversations, that a running session can move to another account, that agents can move themselves, and that it is broken apart by several model families before any release. Design: three models apart, then together (known-names list, own databases, new tab first, always a fork). Built in `a16196d`, `f9c542c`, `81b8722`.

Tried for real on one machine with the company sign-in: Claude and Codex write through a linked `settings.json`, `plugins`, `config.toml`; a Claude and a Codex pane started as a fork hold the history and leave the original file unchanged. Not tried: anything that needs a second real sign-in.

### First hard review (one model family at its highest effort; "would not merge")

| # | Was | Found | Fixed in `519f148`, checked by |
| --- | --- | --- | --- |
| S01 | Breaking | A first start on an account passed its check, then linked in the usual folder's settings with a credential helper, and ran on that credential. | Settings that the start would link count before it. "settings that the next start would link in…" |
| S02 | Breaking | A move handed aliases to any tab that stayed up, with no sign that it held the conversation. | Claude must name the copy's id to the terminal itself; Codex must show "forked from ID". Otherwise nothing is handed over. "a tab that is up and shows no sign…" |
| S03 | Breaking | Mending a written-over link could remove the only copy when the usual file was a link back to it, and could lose a save made in between. | Set aside, link, look again, put back when it differs. "mending never removes the only copy" |
| S04 | Breaking | A Codex conversation known only from an id on its screen could be the wrong one. | A move takes only what the program, its files or its registration say. "a conversation known only from the screen…" |
| S05 | Breaking | The account moved to was checked once, before the copy opened. | Looked at again, with the program in the new tab, before aliases go. Two tests. |
| S06 | Breaking | A pane restarted by hand kept the old program's account record, lease and permissions. | Record and lease count only for the program they name. "a pane restarted by hand is a person's" |
| S07 | Breaking | The copy started in the folder the conversation began in, reached without the caller's say. | It starts where the pane works now; Claude refuses when the two differ. |
| S08 | Breaking | Aliases could move half way. | All or none, given back on failure. Not forced by a test: a failing alias write is not simulated yet. |
| S09 | Breaking | A setting with a credential turned an as-it-is refusal (somebody else signed in) into a start. | The refusals come first. "a credential in the settings never lifts a refusal…" |
| S10 | Breaking | A quoted TOML key, and a base address in the shell, got past. | Both counted. Two tests. |
| S11 | Breaking | A server with a key in its arguments or a connection string was copied to the new account. | Only a server that can be seen to carry nothing is copied. The seed test. |
| S12 | Hurts | `--lease-id` with an alias pinned nothing, and a wrong lease was ignored. | The alias is resolved first; a named lease must be the pane's. |
| S13 | Hurts | Two starts at once could lose links and each other's record; a dry run called proposed links shared; a folder that went missing stayed a dead link. | Three tests under "what the review of sharing found". |
| S14 | Hurts | `account add` said nothing changed after making one harness's folder. | Every folder is looked at before one is made. |
| S15 | Hurts | Undoing a move closed a tab somebody had begun to type in; messages promised what was not done. | The tab is left; messages say what was done. |

Left open from that review, on purpose, and said in the README:

- What is shared is shared whole: Codex's `config.toml` with its MCP servers, and whatever a shared folder (`plugins`) holds or points to. The list checks names, not what a name leads to.
- On macOS a Claude sign-in lives in the keychain. The folder's own record of who signed in is what is compared; the keychain is not asked.
- Between the last look at the old pane and its closing, a prompt can still arrive there. Then the pane is left open and that is said, when it is seen; a reply that finishes in that moment is not seen.
- Codex marks every conversation as belonging to the account that made it (`account_scoped`). Whether it lets one continue under another account is not known until two real sign-ins are tried.

### Second hard review (two model families at their highest effort; both "would not merge")

Astra at extra high found 40 things, Carbon at high (it has no extra high) 14, largely the same ones. Fixed after it, each with a test under "what the second review … found stays found" or in the self-move tests:

| # | Was | Found | Fixed, checked by |
| --- | --- | --- | --- |
| T01 | Breaking | The waiter could be started by hand for any pane and any account, past the person's word. | It runs for one request that `--self` wrote, and asks for the word again before it acts. "a waiter without a request of its own does nothing" |
| T02 | Breaking | A pane restarted with another conversation while the waiter waited was moved, and told the old text. | The request keeps the program and the conversation; another one stops it. |
| T03 | Breaking | Taking the word back, or another sign-in under the name, did not stop a waiting move. | Asked again at every try; the account's folder and sign-in are held to what they were. Two tests. |
| T04 | Breaking | An agent could give itself the word. | `takeover NAME on` is asked at a terminal by typing the name; a command without one is refused. A threshold, not a lock. |
| T05 | Breaking | Two waiters for one pane. | One request per pane, made in one step; a second is refused while the first runs. |
| T06 | Breaking | The text for the new tab was typed without looking: over a draft, into another program, on a changed sign-in. | Four cases in "what to go on with is typed only into the copy". |
| T07 | Breaking | Codex was "proven" by words on its screen, which scroll away, and its copy's id stayed unknown; the screen's "forked from" id could be read as the pane's own. | Proven by the copy's own file (`forked_from_id`), registered for the new pane. The Codex move tests. |
| T08 | Breaking | A conversation changed inside a running Claude was moved by its old registration. | Refused when Claude reports another one. |
| T09 | Breaking | Something said in the old tab after the copy: the copy was still told to go on. | `diverged`: said, not told, never closed. |
| T10 | Breaking | Mending could write over a file saved in that very moment; the advice told people to remove what could be the only copy. | Nothing is written over; the advice says which to keep first. |
| T11 | Breaking | Settings behind a dead link, unreadable settings, a list over lines, `[model_providers.openai]`, a dotted key, the keyring, `gcpAuthRefresh`, custom headers got past. | The table of Codex cases; unreadable settings refuse. |
| T12 | Breaking | A running peer was not held to its settings. | `recheckAccount` reads them at every prompt. |
| T13 | Breaking | A key inside one word of a server's arguments, or an address that is its own key, was copied. | The seed test. |
| T14 | Breaking | The old pane was closed before the copy had answered once. | Nothing is closed unless `--close` is given; `--self` never closes. |
| T15 | Hurts | `--wait 10m` made a waiter that never gave up; "waiting" was said for a waiter that was gone; the text stayed on disk. | Refused; the status looks for the waiter; the text is read once and removed. |
| T16 | Hurts | Adding a name again took the word back; a new sign-in under the name kept it. | Both the other way round. |
| T17 | Hurts | Two tabs with one name; a read-only pane got a writable copy; a hidden-folder pane could not be moved by its alias; a stale lease id passed. | Tab named for its account; read-only stays read-only; the alias pins by its own lease. |
| T18 | Hurts | The tests read the accounts of whoever ran them. | Every test file loads a home of its own first. |

Tried for real since: a Claude conversation made on one Max account continued on another (2026-12-26). A Codex pane started as a fork writes its copy at once with `forked_from_id`.

Still open after it, on purpose or for want of a way to try it:

- For Claude the proof of the copy is the program's own report of the conversation it runs. That the history is in it is not shown; Claude leaves when it can't find the conversation, and that is caught.
- A person's draft that begins with an empty line, or with the words of the placeholder, reads as an empty input (the adapters' reading of a screen, older than this work).
- A prompt that was waiting in the queue for the old pane when its alias moved goes to the old pane.
- On macOS nobody's folder can be seen from outside, and Claude's sign-in is in the keychain: a pane restarted by hand on another account keeps its record, and the folder's own word is what is compared.
- The model, effort and subagent limit of the old pane are not passed on.
- Short text in a wide Codex editor can't always be confirmed after it is pasted, so Enter is withheld (seen on main too): `--then` may stay unsent in a Codex copy, and the status says so.
- The MCP tools don't say in their answer that Pi, or a peer started as it is, was not checked; the server's own log does.
- What is shared is shared whole (Codex's `config.toml`, the `plugins` folder).
- Not forced by a test: aliases given back when one can't be moved; the mend when a program saves in that very moment.

### Three testers who used it (2026-12-26)

Astra at extra high, Carbon at high and Claude at high each got a copy of the tool and invented homes, and about twelve minutes to make the `account` commands lose a file, share a sign-in or say something untrue: 1,443, 387 and about 520 commands. What they saw, fixed with a test each under "what three testers found by using it stays found":

| # | Was | Seen | Fixed |
| --- | --- | --- | --- |
| U01 | Breaking | Codex's provider said in a parent table, with dots or in braces was not seen; a `config.toml` that is not TOML, has bare carriage returns, zeros or another encoding read as fine. (All three.) | The settings are read as TOML, whole. What is not TOML this reader is sure of refuses. A table of 26 cases, with ordinary settings among them. |
| U02 | Breaking | A usual folder that may not be entered, or is a link in a circle, read as "no settings". | Only "not there" is no settings. |
| U03 | Breaking | `takeover on` took the name from a terminal that a program made for it. | The programs the command was started from are looked at: a coding agent among them is a no. Still a threshold, not a lock. |
| U04 | Breaking | A file named like the record of links, in a form this version did not write, was written over. | Kept; nothing is recorded there. |
| U05 | Hurts | A failed `add` left one harness's folder, and folders in the usual one; a failed `share` had changed one harness. | All or none, for both. |
| U06 | Hurts | The usual folder a file, conversations a file or a link to nowhere, an account's folder a file or gone: called ready or shared, or blamed on the wrong folder. | `unknown`, `unfit`, and the folder that is wrong is named. |
| U07 | Hurts | Claude's `forceLoginMethod`, other clouds' variables, a key kept beside the sign-in, an `env` that is a list, a project's own settings. | All counted; a project's settings count in the folder the peer starts in. |
| U08 | Hurts | An empty folder that was there got no links and no word; a read-only usual folder got two untrue sentences. | An empty folder shares like a new one; `add` names what it linked and what it could not. |
| U09 | Hurts | The same value in other quotes was refused; a mark before the first character made settings unreadable. | Both read as what they mean. |
| U10 | Small | A read-only note was replaced; a refusal made folders; a long name got a label that `add` refused; the live list said nothing of what it didn't understand; a missing `--then-file` printed a raw error; `OPENAI_BASE_URL` stayed in a switched shell. | Each fixed. |

They found nothing in: odd names and labels, links in the account's folder, files of the account's own, a damaged note, twelve and sixteen commands at once, a second sign-in in a folder, one sign-in in two folders, every `move` refusal, huge settings files, the copy of MCP servers, quotes and spaces in the home path.

Seen and left: a command without a Rex server waits half a minute before it says so (all commands do); `--harness` given twice keeps the last; a profile nobody chose and a provider nobody selected are not counted.

### Third hard review (Astra at extra high, Carbon at high; both "would not merge")

Twenty and seventeen findings, about half the same. Fixed, each with a test under "what the third review … found stays found":

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| V01 | Breaking | A Codex copy was proven by the first matching file: another move's copy, an older copy somebody just wrote to, or one an undone try left behind. | Only a copy begun after this try began, and only when there is exactly one. Looked for a few times, since Codex may write it a moment late. |
| V02 | Breaking | `--self` took the pane from `REX_BLOCK`, so an agent could name another pane, with the reach of its own. | The command has to be started from the agent in that pane. |
| V03 | Breaking | The waiter read a request before asking whether it may, took the place of what to tell from the request, and could be any program that knew the id. A second request could take a first one's place while its waiter was being started. | The request is read only in the form this tool writes; the person's word is asked first; the text's place follows from the id; only the waiter that was started for it acts; a request being set up stands. |
| V04 | Breaking | The word taken back while the new tab came up, or another conversation in the pane between the waiter's look and the move, did not stop it. The text went to whatever program ran in the new tab by then. | Asked again right before the names go and before the text; the move is held to the program and conversation it was asked for; the text goes only to the program that was shown to hold the copy. |
| V05 | Breaking | Aliases moved one by one, and could be left half moved. | One write under the aliases' lock: all or none. |
| V06 | Breaking | A project's settings were read only in the folder a peer starts in, not up to the project's top, and not again at later prompts. Codex's project settings were counted though Codex takes no provider or sign-in from them; what is set for the whole machine was not. | Read up to the project's top, at start and at every prompt; Codex's project settings left out; `/etc/codex` counted. |
| V07 | Breaking | A read-only pane that a person started got a writable copy; the test that was to show otherwise could not fail. | The words the program was started with are asked; the test fails without it. |
| V08 | Breaking | A sign-in on a harness that had none when the word was given kept the word. | Any newly recorded sign-in under the name takes it back. |
| V09 | Breaking | A failed `add` left links in a folder that was there before; a file that a harness keeps open was swapped under it by a mend; a paused holder lost the record's lock. | Only what the command put there is taken away; `history.jsonl` is never mended; the lock is never taken from a holder, and never waited for without end. |
| V10 | Hurts | `--wait` over, waiter still at work: "nothing was moved". A waiter that died in the middle: the same. | `moving` and `interrupted` are said as what they are. |
| V11 | Hurts | Escapes in TOML names were refused (a folder on Windows, a quote in a folder's name); tables under a list of tables, braces over lines and a day with a time after a space too. A wrong escape, a name twice in braces and a zero before a number were let through. | All read as TOML has them. |
| V12 | Hurts | An agent started through an interpreter was not seen; an editor opened on a folder named like an agent was. | The program itself or the script an interpreter runs, and what an agent's shell carries. Not seeing is a no. |
| V13 | Hurts | A server with an empty `env` was left out; an address that is its own key inside one word was copied; a file that a mend set aside was never named. | Each fixed. |
| V14 | Small | The six-hour rule was about a tab, not a conversation; a first line over 256 KB hid a conversation's folder; a pane already on that sign-in under another name was moved to it. | Each fixed. |

Left open after it, with the reasons:

- What to go on with is typed after everything about the new tab was looked at, but not through the queue that `ask` uses: a prompt that another caller sends to the new tab in that very moment can meet it.
- A copy of a Claude conversation has no file of its own until something is said in it, so `peek` shows nothing there until then, and moving it on says "nothing has been said yet".
- A project's Codex settings can't name a provider or a sign-in, by Codex's own word; that was read in its documentation, not tried.
- The skill lets an agent hand over to another harness only on an account that takes over. Whether that is too strict for what the owner wants is theirs to say.

### Fourth hard review (Astra at extra high; Carbon could not run, its allowance was used up; "would not merge")

Twelve findings, asked to keep to what can happen in ordinary use. Fixed, each with a test under "what the fourth review found stays found":

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| W01 | Breaking | A named Claude launch through a shortcut (a link) to a folder looked for the project's settings above the shortcut, not above the folder. The live list did not look at the project at all. | The folder is taken as where it really is; the live list asks for the folder it is asked from. |
| W02 | Breaking | A name moved with its conversation; after the new tab was closed, the name was found again by the old tab's title, on the old account. | A pane whose conversation moved away is not found by its title; the answer says where the name went. |
| W03 | Breaking | A Codex pane that resumed another conversation since it was registered was moved by the old one. | Refused when Codex reports another one, as for Claude. |
| W04 | Breaking | One Codex copy at first could be another move's, with this tab's own written a moment later; the program in the new tab could have left meanwhile. | Looked at twice, and the program has to be the one that was started, still. |
| W05 | Breaking | With the usual `config.toml` gone, what is set for the whole machine was forgotten. | The machine's word stands apart from the account's settings. |
| W06 | Breaking | The owner said something in the old pane while its copy opened; the waiter tried again and told the next copy the old words. | A copy that was opened and undone ends the request. |
| W07 | Breaking | A pane started by `ask new:` is closed by its caller as soon as it answers, so a self-move asked for there had nothing left to move. | Refused there, with what to say instead. |
| W08 | Hurts | A provider named in braces with an escape was not seen; another provider with the word in what it is called was refused. | Names in braces are read like names anywhere. |
| W09 | Hurts | Text that was pasted and not sent was reported as "not typed". | The status says to look at the input box first. |

Left open after it:

- A handoff to another harness by the skill is not held to the person's word once more at the moment it is sent; between looking and sending the word can be taken back.
- Two `--self` calls for one pane in the same millisecond, or one repeated under another time zone, can each think the other's waiter is gone.
- A program that puts its own file into an empty account folder in the moment `add` fills it can lose that file when `add` then fails.
- `tui.theme = "dark"` followed by a `[tui]` table with `theme` is read as two settings, not refused.
- Carbon has not read the code after the third review's fixes.

### Fifth hard review (Astra at extra high; "would not merge")

Twelve findings. Fixed, each with a test under "what the fifth review found stays found":

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| X01 | Breaking | A name that moved away was still found by the old tab's title when written without `@`, or when another agent sat in a split of that tab. | The name is asked first, in both spellings, before any title. |
| X02 | Breaking | Two moves of one Codex conversation seconds apart: one could take the other's copy for its own. | One move of a conversation at a time. A pane whose conversation already continues in another tab is moved from there. |
| X03 | Breaking | A conversation resumed inside the program while its copy opened got past the last look; so could one resumed in the new tab before the text was typed. | What the program reports is asked at every look, on both ends. |
| X04 | Breaking | The person said "stop, review only" before the pane rested. The waiter copied that and then told the copy the older "go on implementing". | Something said to the agent after it asked calls the move off. What the agent itself goes on to say does not. |
| X05 | Breaking | A tab somebody put to work before it was seen to be ready was closed when its start timed out. | A tab that is at work is never closed. |
| X06 | Breaking | Codex made read-only by a setting on its command line got a writable copy. | Read as read-only. |
| X07 | Breaking | Who is signed in was asked before the seconds spent looking for a Codex copy, not after; the person's word was not asked again before Enter. | Both asked again at the last moment. |
| X08 | Hurts | Ordinary words in what is told ("allow names to contain", "Enter to confirm") were taken for a question on the screen, and Enter was withheld. | After the paste only what stands outside the input box is asked. |
| X09 | Hurts | A record that could not be written stopped the links; escapes of newer TOML were refused; the same table twice passed when a list of tables stood between. | Each fixed. |

Left open after it:

- For Codex there is still nothing that ties a copy's file to the program in the new tab. One move at a time removes the case of two moves; a person who forks the same conversation by hand in the same seconds can still be taken for it.
- Rolling back a failed `add` or `share` is not a journal of every single change: a failure in the middle of filling a folder on a full disk can leave an empty folder in the usual folder behind.
- The skill's hand-over to another harness is refused by `ask` for an agent that was itself started by another agent; the skill now says to answer the caller instead.

### Fifth hard review, second reader (Carbon at high; "would not merge")

Twelve findings on the code before the X fixes; four were answered by those. Fixed after it, each with a test under "what the fifth review's second reader found stays found":

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| Y01 | Breaking | What to go on with, read from a file, ends in a line break; with that it could never be seen to be all in the input box, and Enter was withheld. What was not told was lost. | Typed as it was meant: one kind of line end, nothing after the last word. What could not be told is kept, and the status says where. |
| Y02 | Breaking | A tab asked for by its title after a move was the old tab on the old account, also while the new one was open. | A title finds the tab the conversation is in. With that tab closed, the answer says where it went. |
| Y03 | Breaking | The plain `account` screen did not look at the project it was asked from; what is set for the whole machine was only asked about the keyring. A folder in no project had its home folder's settings counted as its project's. | All three as they are. |
| Y04 | Hurts | `takeover NAME on --harness claude` allowed it for every harness and said nothing; `--then` with `--then-file` dropped one. | Refused, in words. |
| Y05 | Hurts | A person at a terminal inside an editor that has an agent built in was taken for the agent. Options between Codex's `resume` and the id hid the id. | An editor is not an agent; the id is found. |

One finding was tried and is not so: started through a shortcut to a folder, Claude keeps the conversation under the folder's real place (tried on 2026-12-26), which is where the move looks.

Left open after it:

- `acct use NAME` moves a shell, which is in no project until something is started from it: a project's settings are asked when a peer is started, not when the shell is moved.
- A machine that hides other users' programs from `ps` can't show what started a command: `takeover on` and `--self` are refused there.
- A lease runs out after four hours; a pane started with wider permissions than usual gets a copy with the usual ones after that.


### First real moves between two sign-ins (2026-12-26)

The owner's own sign-ins for a personal and a company plan, in a configuration of its own: a tab moved by command and a tab that moved itself, with Claude Code 2.1.358 and Codex 0.179 on Linux. All four went through in the end, and each copy answered with the word it was told before the move. Nothing below was found by a test or a reader; each has a test now, under "what the first real moves between two sign-ins found stays found" and beside it.

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| Z01 | Breaking | Claude on that machine tells the terminal nothing about its conversation. Every Claude tab a person had started was "can't be told for certain": none could be moved. | Claude's own note for the running program says it, for that very program. It is believed over what the pane was started with. |
| Z02 | Breaking | In the new tab Claude asks whether a conversation another account started may be copied. The move saw "a start-up prompt", closed the tab and gave up: no conversation could change account at all. | The move answers that one question and says so. Another question stops it, and what was asked is shown. |
| Z03 | Breaking | Codex asked "Hooks need review" in the account's folder, where the same hooks have another path. | The answer given for the usual folder is said again for the account's, for the same file with the same mark. |
| Z04 | Breaking | After each turn Claude draws a suggestion in its input box. It was read as something typed: a move by the agent itself waited until it gave up. | Faint letters are told from typed ones in the terminal's own output. |
| Z05 | Breaking | A question to a new Codex pane was pasted and never sent: its first screen has no rules and drifting dots, a full row is followed by an empty one, and the mark of more above touches the text. | The paste is confirmed on that screen. What was strict stays strict. Since 0.6.0 a question to Codex is always long enough to be folded into one item; text that is not folded, as after a move, is confirmed with the same proof: under it only the status lines that stood there before. |
| Z06 | Breaking | Codex on Linux shows no other program which conversation a tab runs that was started without one, and the answer was "nothing has been said yet". | It tells its own commands: the move is asked for from inside the tab. From outside the answer says so. |
| Z07 | Hurts | The command that asked for the move from the tab's shell mode was written down as the person's, and called the move off. | What is typed to the shell is not said to the agent. |

Seen and left as it is:

- An agent in a pane, asked by another agent to move itself, said no twice: on that machine an account change needs the owner's word, and a peer's request is not that. Whether an agent moves by itself when its own plan runs out was not seen; that needs a plan to run out.
- A waiter that was stopped leaves its request behind; the next request takes it over.
- No recording of a real move: it would show real accounts, and this repository is public.

Left open after it:

- On macOS none of this was tried. There the note's own time stands in for the system's count of when a program started.
- A conversation Codex named to its command stays the pane's on record. A new conversation started in the same Codex afterwards is not seen.
- A person who moves their own tab from its shell mode needs the account to be one that takes over, as an agent does.

### The pull request's first run and first reader (2026-12-26)

GitHub runs the tests where no Rex is installed, and on macOS, where the folder for temporary files is reached through a link. Neither is so on the machine this was built on. Codex read the pull request as it was opened.

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| AA01 | Hurts | A waiter that was started for a request that is not there was refused only after Rex was looked for: without Rex it said that Rex is missing. | Refused before Rex is asked for. The tests are also run without Rex on the path. |
| AA02 | Test | Three tests took the path they made for the path the program reports. Through a link those differ, and so did a count of answers that are written under both spellings of a path. | The tests make their folders by their real path, and one test reaches the folders through a link on purpose. |
| AA03 | Test | A test looked for a harness's name anywhere in a listing, and found it in a folder's path. | It reads the rows. |
| AA04 | Breaking | The copy Codex wrote down was taken as proof of what the new tab runs. A program that went on to another conversation after writing it was still handed the names. (Codex's review) | The program in the new tab is asked once more what it runs, right before anything is handed over. |
| AA05 | Hurts | A Claude pane that may not start subagents got a copy that may. (Codex's review) | The ban is read from the words the pane was started with, as read-only is, and goes along. |
| AA06 | Breaking | Styles written with colons were read number by number: the last number of a colour, or the kind of an underline, could be taken for "faint", and a typed draft for a suggestion. Then a prompt could be pasted over it. (little-person) | Styles are split at ";" only. |
| AA07 | Breaking | Two calls for a move of the same pane at the same moment each saw no request, and the second cleared away what the first had just written, and started a second waiter. (little-person) | Looking, clearing away and writing a request are one step, under a lock for that pane. |
| AA08 | Hurts | The new tab was asked what it reports, not what is known of it for certain, as the file Codex has open. (little-person) | Both are asked. |

### What that review left open (2026-12-26, after 0.7.0)

Everything the two reviewers called non-blocking, and two things found while getting the pull request green. Thirteen deliberate breaks, one or more for each row with code in it: all caught.

| Row | Class | What was wrong | Now |
| --- | --- | --- | --- |
| AB01 | Hurts | A settings file that can't be read was blamed on the account's own, also when the torn one was a project's or the machine's. | The file is named: the account's, the usual folder's, the project's or the machine's. A link is named by where it leads, once. |
| AB02 | Hurts | `acct use` linked the first harness's folder before the second harness was checked, so a refused switch had changed a folder. | All are checked, then all are linked. |
| AB03 | Hurts | Who is signed in to a Claude folder was read beside the folder whenever its path was the usual one, also when it was named as a folder and Claude keeps the sign-in inside. | Decided by how the account names the folder, as everywhere else. |
| AB04 | Hurts | With two spellings of the usual folder and different answers about one hook, the second answer was written to a line that does not exist. Every start wrote the settings again. | What each name is to say is worked out first. The later spelling stands, and the second call writes nothing. |
| AB05 | Hurts | The shared `config.toml` was written without a lock: two Codex starts on different accounts in the same moment could lose one of the two answers. | Written under the lock the record of shared names uses. Eight starts at once keep eight answers. |
| AB06 | Minor | What a pane's start takes away was read from this program's environment, not from the one the start was given. | From the one it was given. |
| AB07 | Minor | `account move --status` with an empty `REX_BLOCK` stopped at the empty text. | Rex is asked which pane this is. |
| AB08 | Hurts | Tools a person took away from a pane of their own, other than Agent and Task, did not go along to the copy. (Codex) | Every one goes along, each rule as a word of its own: one in brackets can hold commas and spaces. |
| AB09 | Test | `HOSTS-19` looked for the program the asker started right after the asker ended. In three of five runs on GitHub, one Ubuntu job failed on it. | It looks for two seconds, and for a program whose length is this run's own. |
| AB10 | Gate | Two faults showed only on GitHub: where no Rex is installed, and where the folder for temporary files is a link. | The gate runs the tests a second time that way (`scripts/test-like-github.sh`). A Rex in a place that can't be hidden is said, and then only the linked folder is tried. |
| AB11 | Hurts | On a Mac the words of a running command come from `ps`, which says nothing about where one word ended. A rule in brackets arrived in pieces, so `Bash(git push *)` was passed on as three rules that match nothing, and `Bash(rm -rf *)` ended the list at `-rf`. (little-person, on the pull request for AB01 to AB10) | The pieces are put together again until the bracket closes, also after `--disallowedTools=`. A bracket that never closes takes nothing after it along. |

## What the hosts pull request left open (2026-12-26, issue 37)

Ten things were written down when the pull request for other machines was merged. None of them sent a question to the wrong place. All ten are taken up here.

| # | Was | Found | Fixed |
| --- | --- | --- | --- |
| AK01 | Hurts | A second question to a Codex pane a person opened on Linux was refused, because Codex hides its folder there. The refusal gave a command with the lease ID, and `peek` was refused with advice that only works for `ask`. Seen for real in the release check of 0.7.0. | A pane `rex-agents` opened on this machine is asked and read by its ID or its name: the lease says which folder it was opened in, and the lease and the program are checked again before a paste and before Enter. Somebody else's pane, another program in the pane, a lease that ended, a caller from another repository and another machine are refused as before. `peek` gets advice that works for `peek`. |
| AK02 | Hurts | On Linux nothing said which conversation a Codex pane writes, so `ask` read answers off the screen and `peek` found no conversation. | The conversation is found by the request that was just sent: its ID is long and random, only files changed since it was sent are read, a helper's conversation is left out, and two files that hold it name nothing. Whoever asked reads the request back out of it before it counts as certain. |
| AK03 | Small | `spawn --as @name` did not say how to ask that pane next. | It says the command, and gives it as `askNext` in `--json`. A test asks with the command it gives, here and on another machine. |
| AK04 | Small | `fanout` on another machine looked the same folder up once for each harness, and refused a missing one once for each. | One look before any pane opens, and one refusal. |
| AK05 | Small | The wait for a new editor counted from the first idle report. A harness that went back to work and reported idle again was given no time to draw. | The wait starts again at the next idle report. |
| AK06 | Small | Codex's last status row counted as the row from before whenever it kept its end, whatever was gone from its start. | Only when what is gone is the shortcuts. |
| AK07 | Small | A made-up block ID on another machine, or somebody else's pane there, was told to try a wider scope, which finds neither and takes long there. | "No such pane, or not yours", and nothing more. A pane that was opened from here and is outside the folder that was asked for keeps the advice that helps. |
| AK08 | Small | A harness missing on another machine "wasn't found, or looking took too long". Those are two things to do. | Not installed is said when the machine answered in full. Otherwise what stopped the look is said. |
| AK09 | Small | `peek` on a pane with a draft nobody sent said "No conversation yet". | It says that something is typed and not sent, and that a question is refused until then. What was typed is not shown. |
| AK10 | Small | A question in a `fanout` that did not finish left its pane open and gave no command to close it. | The command is in the error and in `closeCommand`. |
| AK11 | Test | Two tests had time limits that a Mac at a load above 50 exceeded. Which two was not written down, and the machine that showed it can't be asked. | A best guess: the four tightest clocks in the tests for hidden folders and other machines were widened where the limit is not what the test proves (half a second for four million letters, ten seconds for a program that would hang for thirty, three and five seconds for an answer that ends the wait when it comes). If the two were others, they are still tight. |
| AK12 | Hurts | A quick answer from Codex was on the screen within a second of the first look for its conversation. The second look was put off, the answer was taken from the screen, and the pane stayed unknown to `peek`. The pane was also written down under whatever ran in front, at every look. (little-person) | One more look, at once, before an answer is taken from the screen. The harness's own process is written down, once. |
| AK13 | Hurts | `wait` on a question to a Codex pane that was started on a named account looked for the conversation in the usual folder, where Linux hides what Codex was started with. The answer was taken from the screen and `peek` stayed without the conversation. (little-person, #44) | A wait that is picked up later reads from the folder of the account the pane was started on: by its lease, or by the record of its start once the lease has run out. |
| AK14 | Hurts | A quote of two paragraphs right above Aider's named editor has a bare `>` row between them. It was taken for a draft, so the pane was refused as holding something unsent. Checked against Aider 0.86.2: a named mode repeats its name on every row of a draft, blank ones too. (#34) | A bare `>` above a named editor is history like the quote around it. In bare mode, where a quote and a draft look the same, nothing changes. |
| AK15 | Hurts | An agent that moved its own conversation to another account gave a few sentences to go on with. In the new tab they stood in Claude Code's box and were never sent: Claude Code draws the rows a long line wraps to two columns in, and with more rows than its box shows it puts "↑ 5 more" in the top rule and the prompt's row out of sight. Neither was understood, so the text could not be checked and Enter was held back. Two older tests had Claude Code's rows at the left edge, which it never draws. (found recording the README clip of a move, with two real accounts) | The rows after the first are read two columns in. A box with rows above it is read from its top rule; the text is taken as checked when, drawn as Claude Code draws it (measured in a real pane: four columns fewer than the rule, whole words, a long word cut at the edge), it ends in exactly the rows shown and has exactly as many before them as the rule says. One row more is refused: a first version allowed some, and a reviewer showed that something else could then stand there unseen. Where the drawing was not measured (two spaces where a row ends, a wrap at the start of a row, a word longer than a row unless it stands after other words and ends in the next row, a character of unsure width) Enter is held back as before. A screen with such a box counts as holding a draft, and only the box at the foot of the screen is looked at: a rule like its top rule, quoted in the output above an empty box, made the first version call that empty box a draft. |
| AK16 | Hurts | `hosts --full` asks Codex about its plan by starting it in a group of its own, and ends it when it is itself told to end. It began to listen for that only after Codex was started. Told to end in the moment between, it ended and left Codex running. `HOSTS-19` (AB09) failed for this once more on GitHub after it was given two seconds; looked for every millisecond instead of every fifty, it failed 35 times in 40 here. | It listens before it starts Codex. `HOSTS-19` now tells the asker to end in the very moment its program has started: 0 failures in 40. |
| AK17 | Test only | The test that a forked Codex pane's own conversation is not taken from the "forked from" line gave the adapter process number 1. The adapter looks at the open files of that process and everything under it, which is every program on the machine. With exactly one Codex running anywhere on the machine, that Codex's conversation was taken for the pane's, and the gate failed on a change to one line of documentation. | The test gives its own process number. A test must never hand an adapter a process that other people's programs run under. |

Each fix has a test that fails without it: every one was taken out again once, and its test failed.

