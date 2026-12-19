# CLI and API inventory

The CLI owns text, JSON and exit status. Rex owns the terminal, and each harness renders its own editor. There is no browser or theme surface in this package. Each row lists the observable states to exercise. Check affected commands with a terminal and a pipe. Inspect both stdout and stderr.

| ID | Action and implementation under src/ | States | Automated coverage under tests/ |
| --- | --- | --- | --- |
| F001 | Inspect help and version in cli.ts | No arguments, explicit help, bad flags, missing value | launch-cli, mcp-aliases-hosts |
| F002 | Inspect adapters or extend the SDK in adapters/, sdk.ts | Built-in, custom, missing executable, invalid manifest, enforced or advisory flags | adapters |
| F003 | Set up, inspect or remove skills in core/setup.ts | Missing, installed, shared, foreign, dry run | scripts/check-constraints.sh installation rehearsal, manual setup review |
| F004 | Diagnose a server with doctor in core/setup.ts and rex/client.ts | Missing binary, offline, denied, unsupported input, healthy, selected host | rex-delivery |
| F005 | List hosts and discover panes in core/discovery.ts | Zero, one or many, self, idle, busy, blocked, unreachable, foreign, ambiguous | orchestration, mcp-aliases-hosts |
| F006 | Name and resolve targets with alias in rex/state.ts and core/discovery.ts | Set, list, remove, conflicting name, stale, wrong scope, other server | mcp-aliases-hosts |
| F007 | Spawn a window or split in core/spawn.ts | Booting, ready, timeout, exited, approval, trust, read-only, default, explicit dangerous | orchestration, adapters, mcp-aliases-hosts |
| F008 | Peek at turns in core/peek.ts | Pending first turn, one or many turns, search, missing transcript, redacted, screen fallback | orchestration, mcp-aliases-hosts |
| F009 | Ask an alias, block or fresh pane in core/ask.ts, core/paste.ts and rex/client.ts | Queued, busy, draft, dialog, long or wrapped input, collapsed paste, changed editor, lost connection, Enter failure, delivered | rex-delivery, orchestration, mcp-aliases-hosts |
| F010 | Resume or read results with wait and result in core/ask.ts and rex/state.ts | Running, completed, timed out, blocked, failed, unknown ID, reconnect | mcp-aliases-hosts, osc-and-security |
| F011 | Run a headless request in core/spawn.ts | Unsupported, successful, timed out, stdin error, nonzero exit, empty output | adapters, orchestration, peer-requests |
| F012 | Fan out in core/fanout.ts | Invalid set, concurrent boot, partial failure, complete, keep, cleanup | orchestration, mcp-aliases-hosts |
| F013 | List leases and close panes in core/spawn.ts and rex/state.ts | No leases, leased, busy, needs human, replaced process, unleased, already gone | mcp-aliases-hosts, orchestration |
| F014 | Configure and serve MCP in mcp/server.ts | Config, tool discovery, requests, malformed frames, errors, redaction, disconnect | mcp-aliases-hosts |
| F015 | Register sessions in cli.ts and pi-extension/ | Missing identifiers, interactive, silent RPC, duplicate load, stale registration | orchestration, adapters |
| F016 | Select effort on a new launch in cli.ts and adapters/ | Valid level, invalid level, mixed group, independent permissions | launch-cli |
| F017 | Save direct text files with local Pi in pi-extension/output.ts and store-output.ts | Allowed output, link, directory replacement, attempted escape, incompatible profiles | launch-cli |

Privileged actions require separate authorization. Use synthetic fixtures for unsafe profiles, other owners' panes, network failures and credentials. See [status](../STATUS.md) for the boundary between live and simulated coverage.
