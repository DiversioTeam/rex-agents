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

Run `pnpm build` first. You need Rex, asciinema 3, agg, jq, Bash and DejaVu Sans Mono. Run from the project root. Each command replaces its own recordings in `docs/assets`.

- `node scripts/record-demos.mjs` creates a private Rex session, a temporary config and the demo alias. It exercises the compiled CLI, collects three answers, closes the lease and checks a headless launch. Then it records the two account clips.
- `node scripts/record-demos.mjs --accounts` records only the four account clips (accounts, sharing, takeover, wrong sign-in). They need no Rex session: the script makes a home folder with two invented accounts, names them with the compiled CLI and shows the real output. A refusal is shown from stderr, folded to the frame. No sign-in of the machine is read.
- `node scripts/record-demos.mjs --providers` separately spends one real headless request on each of Claude and Codex. Only run with authorized provider accounts and supported high-effort models. This example expects each to answer 429.

The recorder displays scripted commands and captures their real filtered stdout. Progress and diagnostics stay out of the clips. It retains output events only, discards machine metadata and caps pauses at 1.2 seconds. Replay each cast with `asciinema play docs/assets/conversation.cast` or substitute `resume`, `adapter`, `fanout`, `accounts` or `wrong-sign-in`. Review the GIFs before committing. Run `node --test dist/tests/docs.test.js` after building to exercise the guardrails.
