# CLI and API inventory

The CLI owns text, JSON and exit status. Rex owns the terminal, and each harness renders its own editor. There is no browser or theme surface in this package. Each row lists the observable states to exercise. Check affected commands with a terminal and a pipe. Inspect both stdout and stderr.

| ID | Action and implementation under src/ | States | Automated coverage under tests/ |
| --- | --- | --- | --- |
| F001 | Inspect help and version in cli.ts | No arguments, explicit help, bad flags, missing value | launch-cli, mcp-aliases-hosts |
| F002 | Inspect adapters or extend the SDK in adapters/, sdk.ts | Built-in, custom, missing executable, invalid manifest, enforced or advisory flags | adapters |
| F003 | Set up, inspect or remove skills in core/setup.ts | Missing, installed, shared, foreign, dry run | scripts/check-constraints.sh installation rehearsal, manual setup review |
| F004 | Diagnose a server with doctor in core/setup.ts and rex/client.ts | Missing binary, offline, denied, unsupported input, healthy, selected host | rex-delivery |
| F005 | List hosts and discover panes in core/discovery.ts | Zero, one or many, self, idle, busy, blocked, unreachable, foreign, ambiguous | orchestration, mcp-aliases-hosts |
| F028 | Look at the machines with hosts in core/hosts.ts, core/machine.ts, core/plan-usage.ts and core/host-text.ts | Up, limited, away, seen before, never seen, older or newer rex-agents, none there, two labels for one machine, hostile answer, unknown name | hosts |
| F006 | Name and resolve targets with alias in rex/state.ts and core/discovery.ts | Set, list, remove, conflicting name, stale, wrong scope, other server | mcp-aliases-hosts |
| F007 | Spawn a window or split in core/spawn.ts | Booting, ready, timeout, exited, approval, trust, read-only, default, explicit dangerous | orchestration, adapters, mcp-aliases-hosts |
| F008 | Peek at turns in core/peek.ts | Pending first turn, one or many turns, search, missing transcript, redacted, screen fallback | orchestration, mcp-aliases-hosts |
| F009 | Ask an alias, block or fresh pane in core/ask.ts, core/paste.ts and rex/client.ts | Queued behind a live or stale caller, busy, draft, dialog, long or wrapped input, collapsed paste, changed editor, lost connection, Enter failure, delivered | rex-delivery, orchestration, mcp-aliases-hosts, osc-and-security, demo |
| F010 | Resume or read results with wait and result in core/ask.ts and rex/state.ts | Running, completed, timed out, blocked, failed, unknown ID, reconnect | mcp-aliases-hosts, osc-and-security |
| F011 | Run a headless request in core/spawn.ts | Unsupported, successful, timed out, stdin error, zero exit with an unfinished write, nonzero exit, empty output | adapters, orchestration, peer-requests |
| F012 | Fan out in core/fanout.ts | Invalid set, concurrent boot, partial failure, complete, keep, cleanup | orchestration, mcp-aliases-hosts |
| F013 | List leases and close panes in core/spawn.ts and rex/state.ts | No leases, leased, busy, needs human, replaced process, unleased, already gone | mcp-aliases-hosts, orchestration |
| F014 | Configure and serve MCP in mcp/server.ts | Config, tool discovery, requests, malformed frames, errors, redaction, disconnect | mcp-aliases-hosts |
| F015 | Register sessions in cli.ts and pi-extension/ | Missing identifiers, interactive, silent RPC, duplicate load, stale registration | orchestration, adapters |
| F016 | Select effort on a new launch in cli.ts and adapters/ | Valid level, invalid level, mixed group, independent permissions | launch-cli |
| F017 | Save direct text files with local Pi in pi-extension/output.ts and store-output.ts | Allowed output, link, directory replacement, attempted escape, incompatible profiles | launch-cli |

Privileged actions require separate authorization. Use synthetic fixtures for unsafe profiles, other owners' panes, network failures and credentials. See [status](../STATUS.md) for the boundary between live and simulated coverage.

## Peer sessions and extension points

These rows extend the original command inventory. Paths are relative to `src/`. Test names refer to `tests/*.test.ts` unless a script is named.

| ID | Action and implementation | Observable states | Coverage |
| --- | --- | --- | --- |
| F018 | Continue a conversation or consult a third local peer, `core/ask.ts` | First and subsequent turns, incoming parent, depth exhausted, wrong caller, cycle, replaced process | orchestration, scripts/live-roundtrip.mjs |
| F019 | Pin an existing local block with a known lease, `core/discovery.ts` and `core/ask.ts` | Missing directory, matching PID and start, moved checkout, expired or wrong lease, foreign server | orchestration |
| F020 | Collect a marked answer without a private log, `core/ask.ts` | Complete, partial, wrong ID, old text, another foreground PID, draft, advisory fidelity | orchestration, rex-delivery, demo |
| F021 | Check an adapter file without launching it, `adapters/registry.ts` and `adapters/declarative.ts` | Valid, warning, missing executable, invalid mode or fields, alias collision, one-shot command | manifest, demo |
| F022 | Implement a typed adapter and test its editor and reply contract, `sdk.ts` and `adapters/types.ts` | Matching and unrelated process, ready, draft, blocked, correlated and unrelated reply | adapters, rex-delivery |
| F023 | Discover via a Rex batch and wake on events, `rex/client.ts` | Batch, fallback, partial event, unrelated event, watcher closed, timed poll | rex-delivery |
| F024 | Install or upgrade a launcher, `scripts/install.sh` and `scripts/build-release-archive.sh` | Archive, checksum error, install directory, setup skipped, existing launcher | scripts/check-constraints.sh, release |
| F025 | Filter and frame peer content, `security/redact.ts` and `security/policy.ts` | Control sequences, sample credentials, embedded delimiters, raw opt-in, repository boundaries | osc-and-security, mcp-aliases-hosts |

## Terminal and state inventory

The product surfaces are the text stream, JSON stream, stderr and exit code. There is no browser, theme toggle or pointer interaction in this package. The terminal owns scrolling, selection, focus, colors and text size. Harnesses own their editors. Check terminal wrapping with 39, 76, 144 and 192 columns at ten logical pixels per cell. Use ordinary and redirected output. Use fabricated data for captures.

| Surface | Cases to inspect | Access and recovery |
| --- | --- | --- |
| Help, manual, version and usage errors | Empty invocation, command topic, many flags, long examples, bad topic, missing option value | Offline caller, no setup, keyboard navigation in a pager |
| Setup, status, remove, doctor and adapters | No tools, one or six tools, custom ID, long executable path, stale copy, warning, dry run, malformed manifest | Unmanaged directory, read-only storage, sandbox denial, unavailable or older Rex |
| Hosts, list, alias, leases and close | Empty, one, many, long multilingual labels, duplicate, expired, busy, blocked, partially reachable | Owner, peer, human pane, remote host, wrong server or process, reconnect |
| Peek and register-session | No transcript, first turn pending, one or many turns, long text, no search hit, invalid search | Self, missing registration, filtered tool text, advisory screen, inaccessible file |
| Ask and spawn | Booting, queued, idle, active tool, draft, permission dialog, clipped paste, verified Enter, lost connection, cancelled process | Existing, fresh, headless, read-only, default, explicit bypass, hidden directory, scope refusal |
| Wait and result | Unknown ID, delivered, running, blocked before or after delivery, timed out, completed, failed | Read saved result, resume a delivered ID after reconnect, preserve an uncertain paste |
| Account | Nothing named, usual folders named, new folder not signed in, signed in and not recorded, another named sign-in there, a stranger's sign-in there, name forgotten, note from a newer version | Which, list, add, adopt, env for a shell, launch with `--account`, a shell on a named account starts peers there (pane and headless), a key in the shell is named and left out, sign-in checked before a fanout and before each prompt, read a peer's conversation from the folder its program uses; Antigravity refused; remote host refused; Pi unchecked and said so |
| Account sharing | New folder, folder that was there before, a file of the account's own under a shared name, a link written over (same words, other words, the usual file a link back), a usual folder without the entry, an entry that leads nowhere, a harness upgrade that adds a file, Pi, two starts at once | `add`, `share`, top-up at every start; Claude's servers and trusted folders copied once without anything that carries a key; settings that name another credential or can't be read |
| Account move | Idle, working, a draft, a question, nothing said yet, already there, another sign-in on the destination, conversations not shared, kept elsewhere, changed inside the program, known only from the screen, a pane restarted by hand, a read-only pane, a hidden folder, Claude and Codex | New tab named for the account; proof by the program's own report (Claude) or the copy's own file (Codex); nothing handed over without it; old pane stays unless `--close`; a person's pane never closed; aliases all or none; undo leaves a tab somebody typed in |
| Account self-move | No word from the person, the word taken back while waiting, another sign-in under the name, another conversation or program in the pane, a pane that never rests, a second request, a waiter that is gone, a conversation moved a moment ago, `--wait` that is no number | `takeover on` only at a terminal; one request, one waiter, used once; `--then` typed only into the copy while it waits with nothing typed; `--status`; `account options` read fresh, with sign-ins that have no name |
| Fanout | No selection, one or many workers, long response, progress, early exit, mixed failure, complete, kept panes | Unsupported flags, blocked worker, ownership checked on cleanup |
| MCP and Pi | Config, initialization, tool listing, malformed frame, tool error, EOF, reload, silent RPC | Stdio client, scoped output tool, denied path, replaced directory |

## Follow-up checks

| ID | Action and implementation | Observable states | Checks |
| --- | --- | --- | --- |
| F026 | Verify a release tree and tap update in docs/runbooks/release.md and scripts/update-tap.sh | Uncached head, squash merge, wrong tree, renamed default branch, unchanged or divergent formula | release |
| F027 | Recover a failed live gate in tests/live-cleanup.ts | Closed, already gone, skipped, disconnected, malformed reply, private state retained | live-safety |
| F006, F007, F011 | Pick an alias or session, recover after startup or headless failure | Repeated prefix, quoted host, local and remote hints, absent or untrusted session ID | orchestration, peer-requests, launch-cli |
| F016, F017 | Select a launch mode and restricted Pi profile | Empty argument, conflicting permissions, old and compatible controls, disabled subagents | launch-cli |
| F009, F020 | Verify the editor and recover a delayed reply | Quoted history, multiline draft, wide model footer, later tool foreground, original process restored | adapters, rex-delivery, orchestration |
