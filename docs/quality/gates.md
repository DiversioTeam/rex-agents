# Quality Gates

## One local gate

Run `./scripts/verify.sh` from the checkout after installing dependencies. It checks free space, requires Rex and starts an uncached local-ci snapshot with GitHub reporting disabled. The normal checks include shell and syntax lint, type checking, build, command layout, documentation, package, workflow and offline installation checks. The live demo uses the built CLI and a private Rex session, then verifies six concurrent callers against the same peer. No browser, listening port or model credentials are required. The separate provider gate below uses real accounts.

Confirm the demo passed in the test log. Record the run ID, commit and tree from `local-ci show RUN_ID --json`. Once the branch is pushed, use `local-ci publish RUN_ID` only for the tested commit. There is no staging application in this package. Tagging and releasing are separate owner-approved operations.

## Individual checks

```bash
pnpm check
node scripts/check-tarball.mjs
bash scripts/check-constraints.sh
local-ci run --no-github
```

## Active Type & Security Gates

- **TypeScript (`tsc --noEmit`):** strict mode with `noUncheckedIndexedAccess`.
- **Tarball & Manifest Gate (`scripts/check-tarball.mjs`):** blocks lifecycle/install scripts, blocks runtime dependencies, and verifies exact file inclusion in `npm pack --dry-run`.
- **Portability & Rehearsal Gate (`scripts/check-constraints.sh`):** verifies `CLAUDE.md` pointer, `SKILL.md` <= 500 lines, zero hardcoded `/Users/` or `/home/` paths in `src/`, `skills/`, or `scripts/`, offline `scripts/install.sh` installation rehearsal, and Ruby syntax check (`ruby -c`) on generated `Formula/rex-agents.rb`.
- **Shell & Workflow Security:** `sh -n scripts/install.sh`, `shellcheck scripts/*.sh`, `pinact run --check`, and `zizmor --persona regular .github/workflows`.

## The tests as GitHub runs them

`scripts/test-like-github.sh` is the gate's last step. It runs the built tests once more without Rex on the path, with an empty home folder and with a folder for temporary files that is reached through a link, as on macOS runners. A test that leans on this machine's Rex, on somebody's home folder or on a path being its own real path fails here before a push, not after it. Where Rex is installed in a place this tool looks in whatever the path says (`/Applications`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`), the script says so and tries the linked folder only.

## Common Failures

- Adding `prepublishOnly` or `prepare` to `package.json` -> blocked by `scripts/check-tarball.mjs`; keep build steps explicit in `.local-ci.toml` and `.github/workflows/`.
- Unpinned GitHub Action tag (e.g. `actions/checkout@v4`) -> blocked by `pinact run --check` and `.github/workflows/workflow-security.yml`; pin full 40-char commit SHAs.
- Writing machine-specific paths in examples or tests under `src/` or `skills/` -> blocked by `scripts/check-constraints.sh`; use `os.homedir()`, `$HOME`, or `mkdtempSync(tmpdir())`.

## Adapter smoke test without model credentials

After `pnpm build`, run `REX_AGENTS_LIVE_DEMO=1 node --test dist/tests/demo.test.js` with a local Rex server. Expect two passes and zero skips. This tests the example JSON adapter, the real CLI and two sequential turns followed by six concurrent requests in one Rex pane. The offline suite runs only the headless portion. See the [contributor walkthrough](../../CONTRIBUTING.md#start-with-a-working-peer).

## Live pane delivery

Run the whole snapshot gate with a trusted working directory where the installed harnesses can start without onboarding. This opt-in test makes three real model requests per installed built-in harness. It creates a private Rex session, uses a separate lease directory, passes test text over stdin and checks the matching user turns locally. Only the newly created leases are closed. No browser or port is involved.

```bash
df -h .
REX_AGENTS_LIVE_CWD="$trusted_directory" local-ci run --no-reuse --no-github
```

Use an absolute path. Inspect the test log for `Live Rex pane delivery` and each installed harness. With the variable unset, the live test is explicitly skipped. Record the run ID and tree from `local-ci show <run-id> --json`. Never publish live transcripts, the working directory or host addresses.

A close error points to the private recovery directory without printing its path. Check the test session and lease owner before retrying a close. The gate retains state after an uncertain pane close, even when a later sweep succeeds.

The harness gate verifies structured user turns where the adapter maps a pane to its own transcript. OpenCode and Aider instead require a new visible answer for each question. The gate reports these as screen evidence only. If cleanup encounters an unreachable server, the private `rex-live-*` state directory under the system temp directory retains the leases. Inspect the matching directory before recovering its exact leases with `REX_AGENTS_STATE_DIR` and `rex-agents close`. Never kill a session containing an unrelated pane.

The Pi viewport check was exercised at 40 columns by 75 rows. In a separate expanded editor, Rex's trimmed capture dropped Markdown line-ending spaces and the untrimmed capture padded the screen to its width. Neither representation distinguished authored trailing spaces. Verification therefore withholds Enter for ambiguous whitespace.

## Live peer consultations

Use a dedicated Rex session and fresh leases. Build once with `pnpm build`. Run `node scripts/live-roundtrip.mjs LEASE_A LEASE_B` from their owner block and directory, adding further lease IDs to exercise all ordered pairs. Each sender needs permission to run a shell command. The runner checks the child request’s parent ID, sender, target and returned challenge. Never point this at someone’s working session. After a partial paste, inspect the request and leave the draft untouched.

The offline suite covers routing for every pair of built-in IDs, including two instances of one harness. It sends all 36 simulated requests and resumes them in reverse order with multiple replies visible per pane. This checks adapter selection, envelope generation, the request ledger and request-specific answer matching. It cannot demonstrate model behavior, provider authentication or whether a harness permits outbound tool calls.

## README recordings

The README shows four clips: `ask`, `fanout`, `move` and `accounts`. Each is a `.cast` (the frames as text) and the `.gif` made from it, in `docs/assets`. The first three run real Claude Code and real Codex. The fourth runs no agent.

### What a clip is

A clip is not a screen recording. The recorder reads each pane's screen from Rex several times a second, draws the panes side by side in boxes with a row of steps under them, and writes those frames into the cast itself. So what is in the file is exactly what was drawn, and it can be checked as text before any picture exists.

- **Real agents, invented surroundings.** The agents run in a private Rex session with an invented home folder and [an invented project](../../examples/payments-api). They see none of your settings, skills or conversations. They do use your sign-ins: copies, kept in a folder only you can open (the system's own folder for your user, such as `/run/user/…`), compared with the originals afterwards and removed when the stage closes, also when a take fails.
- **Only the person's words are fixed.** Each clip script in `scripts/demo/clips/` holds the sentence the person types (`says`), the few lines the project's `CLAUDE.md` says about `rex-agents` (`notes`, also shown in the README), and what to wait for. What the agents answer is theirs.
- **Nothing private is drawn.** IDs, addresses and request numbers are drawn as `…`. A frame that still holds this machine's name, your user name, your home folder, any word of a copied sign-in, an address, a key or a pane's number stops the take, and nothing is written.
- **The invented home is a quiet one.** Claude Code's tips, its guesses at what you type next and its companion are turned off, the first-run questions are answered, and the project is trusted. Its pause sign is drawn as `‖`, because the GIF's font has only a picture for it.
- **A few things are left out on purpose**, each a remark by a tool about how it was started or where it runs, not about the work: Codex's count of start-up warnings; the note and the row of periods with which `rex-agents` pads a short question; the letter from its makers that a fresh Claude Code pane announces; and, in `move`, the new tab's greeting, Claude Code's question about copying the conversation (which names the account, and which `rex-agents` answers) and its notice that it cannot use earlier thinking in another organization. The README says the last in words. Each is a named pattern in `film.mjs` or in the clip, with a comment that says why.

### Record

You need Rex, [agg](https://github.com/asciinema/agg) and the DejaVu Sans Mono font, and Claude Code and Codex signed in. Run from the project root, on Linux: the recorder copies Claude Code's sign-in as a file, and on a Mac Claude Code keeps it in the Keychain, where there is no file to copy.

```sh
pnpm install
pnpm build
node scripts/demo/record.mjs ask
node scripts/demo/record.mjs fanout
node scripts/demo/record.mjs accounts      # no agent runs; invented sign-ins
# A move needs two Claude sign-ins: the one the clip starts on ("work") and the one it moves to ("personal").
node scripts/demo/record.mjs move --first-claude WORK_FOLDER --second-claude PERSONAL_FOLDER
```

Each command replaces its own two files in `docs/assets` (`--out DIR` writes elsewhere). A take costs a few short prompts on each account and takes two to four minutes. A take that goes wrong says why, shows the pane it was waiting on, and writes nothing.

A take that is stopped because of a private word says what kind of word it was and where it came from, never the word. Do not add it to a list of exceptions. Find out what drew it: usually a tool's own notice about the account, which belongs with the things left out, as a named pattern with its reason. Then take it again.

Before `move`, make the two folders. Each holds a copy of one Claude Code sign-in: `.credentials.json` and `.claude.json`. For the sign-in in the usual place they are `~/.claude/.credentials.json` and `~/.claude.json`. For a named account both are in the folder that `rex-agents account list` shows for it. Leave out `--first-claude` to start on your usual sign-in. Keep the folders somewhere only you can read, never in a repository, and delete them when you are done.

A second sign-in is made the way the tool itself makes one: `rex-agents account add personal`, sign in once in the folder it names (`CLAUDE_CONFIG_DIR=FOLDER claude`, then `/login`), and `rex-agents account adopt personal`. Your usual sign-in is not touched. That folder holds both files, so it can be given to the recorder as it is.

A copied sign-in that renews first signs the original out, so the recorder refuses a sign-in that renews within 45 minutes. Start Claude Code once on that account (`CLAUDE_CONFIG_DIR=FOLDER claude` for a named one), which renews it, copy the two files again if you work from copies, then record. Which of the two accounts has more of its plan left does not matter: when little is left Claude Code says so with a number, and that number is drawn as `…`.

### Check

1. **Watch each GIF to the end, at the README's width and at a phone's.** Every step lights in its turn and stays long enough to read, and the last picture stands four seconds. Ask: could somebody who has never seen the tool say what happened?
2. **Look at stills** when something looks off, or to show a clip to a reviewer: `node scripts/demo/stills.mjs docs/assets/ask.cast 2 8 99 --out DIR` writes the picture at each of those seconds (99 is the end) as a GIF of one frame, and the same frames as plain text. `asciinema play docs/assets/ask.cast` replays a clip in a terminal.
3. **Run the test.** `node --test dist/tests/docs.test.js` (after `pnpm build`). `DOC-1` reads every cast: whole frames of one size, 97 columns wide, 10 to 35 seconds, output only, nothing that names a person, a machine or a pane, and every `rex-agents` command in it one this version has, with flags it takes. It checks that each GIF is as wide as the README shows it and under 1 MB, that the README links every file, and that the `CLAUDE.md` lines in the README are the ones the clips used. The same test proves it bites: eleven wrong frames, each refused.

### Change a clip

A clip script is short: open the agents, say what was said earlier in the day (before the camera runs, so each tool's greeting has scrolled away), start the film, type, wait for what should happen, stop. `scripts/demo/stage.mjs` builds the private stage, `film.mjs` reads the panes and guards the frames, `panes.mjs` draws them and `cast.mjs` writes the file.

What a clip script uses:

| On the stage | |
| --- | --- |
| `stage.agent(harness, alias, options)` | starts a real agent in a pane |
| `stage.shell()` | a person's terminal in the project |
| `stage.said(block, text)` | something said before the camera runs: typed, sent and answered |
| `stage.type(block, text)`, `stage.key(block, key)` | types as a person does; presses a key |

| On the film | |
| --- | --- |
| `new Film(stage, { panes, steps, cols, rows })` | the panes (a list in a column is stacked) and the words of the steps |
| `film.at(step, pane)` | lights a step and a pane's border |
| `film.until(pane, test)` | waits until the pane's text passes the test, and stops the take with the pane's screen if it never does |
| `film.rest(seconds)`, `film.linger(seconds)` | lets the picture stand; gives the picture that is on now more time |
| `film.show(place, block, { title, note })` | puts a pane that opened later into an empty place |
| a pane's `skip`, the film's `dots` | a notice that is not drawn; a number that is drawn as `…` |
| a pane's `after`, `tall` | its note once it has closed; the rows it really has when its place shows fewer (the place is a window on its last rows, and the whole answer is there to keep when it closes) |

A new clip also needs its section in the README, its name in `DOC-1`'s list in `tests/docs.test.ts`, and a look by somebody who has not seen it.

When a take goes wrong and the pane it shows does not say why, `DEMO_KEEP=DIR node scripts/demo/record.mjs CLIP` also writes `DIR/ran.txt`: the commands the agents ran and how each ended, with every private word struck out. Never the conversations.

What two rounds of review by three models settled, so it is not argued again:

- Two panes of 46 columns, 97 in all, at a 16-point font: 954 pixels, readable in the README without zooming. A third and fourth agent share the right column.
- The row of steps stays. Step 2 names the tool. A step is lit when its picture shows it, not before.
- The first picture already shows a conversation, so the clip starts on the person typing.
- A pane gets the Rex server's surroundings, not the recorder's. Each tool is started through a small script that takes away everything named like a secret, and every folder or address the server was started with for its own tools (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and the like) unless it points into the invented home. Without that, an agent in an `ask` or `fanout` take would have used the real folder.
- What is typed into a pane goes to Rex on standard input, never as a word of a command, so no list of running programs holds it.
- When a look at the panes fails, the filming stops and every wait on it ends at once with that reason (`film.alive()` for a clip's own loops). Before, a clip waited out its own time limit and reported that instead.
- The panes are closed and the copied sign-ins removed also when writing `DEMO_KEEP`'s file fails.
- A pane that closed keeps its answer in its place, greyed, from the first row, with "answered · closed" (`answered` in `film.mjs`). The input box is gone with the pane, and so are the rows only rex-agents reads: the request it typed and the marks around the answer. An answer that vanishes was the worst fault of the first takes, one that showed only its last rows the second.
- The last picture stands four seconds, typing is fast, and waits are cut to 1.2 seconds.
- The person talks as people do ("Ask the reviewer why…"). The command is the agent's.
