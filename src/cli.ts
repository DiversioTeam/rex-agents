#!/usr/bin/env node
import {
  ACCOUNT_SHELL_FUNCTION,
  accountShellLines,
  addAccount,
  adoptAccount,
  accountOptions,
  broughtAlong,
  setTakesOver,
  shareAccount,
  leftBehind,
  listProfiles,
  noteTrouble,
  removeAccount,
  signInHint,
  whichAccounts,
} from "./core/accounts.js";
import { redactSecrets, sanitizeSingleLine } from "./security/redact.js";
import { requirePrompt } from "./core/prompt.js";
import { terminalFields, terminalText } from "./terminal.js";
import { help, validateFlags } from "./help.js";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDangerousArgsEnvVar, resolveDangerousModeFlags } from "./adapters/helpers.js";
import { AdapterRegistry, checkAdapterFile } from "./adapters/registry.js";
import type { PermissionProfile, SubagentPolicy } from "./adapters/types.js";
import { askPeer, getPeerRequestResult, waitForPeerRequest } from "./core/ask.js";
import { discoverAgents, discoverAgentsAcrossHosts, resolveTargetPeer } from "./core/discovery.js";
import { isMoveRequest, moveToAccount, queueSelfMove, readMoveStatus, waitAndMove } from "./core/move.js";
import { startedByAnAgent } from "./core/ancestry.js";
import { fanoutPeers } from "./core/fanout.js";
import { hostsText, hostText, knownMachines } from "./core/host-text.js";
import { forAgents, readHosts, UnknownHostError } from "./core/hosts.js";
import { currentProject, describeMachine, localAgents, readThisMachine, readThisMachineApart } from "./core/machine.js";
import { peekPeer } from "./core/peek.js";
import { inspectSetupStatus, resolvePackageRoot, runDoctor, runRemove, runSetup } from "./core/setup.js";
import { askNextCommand, closeLeasedPanes, formatSanitizedError, runHeadlessPeer, spawnPeerInRex } from "./core/spawn.js";
import { buildMcpClientConfigSnippet, runMcpStdioServer } from "./mcp/server.js";
import { CliRexClient, isRexClientSameAsLocal, RexSandboxError } from "./rex/client.js";
import {
  listActiveLeases,
  listPaneAliases,
  normalizeAliasName,
  registerPaneSession,
  removePaneAlias,
  setPaneAlias,
} from "./rex/state.js";

interface ParsedFlags {
  positionals: string[];
  booleans: Set<string>;
  values: Map<string, string>;
}

const VALUE_FLAGS = new Set([
  "--check",
  "--session",
  "-s",
  "--harness",
  "--harnesses",
  "--cwd",
  "-c",
  "--turns",
  "--search",
  "--prompt-file",
  "--subagents",
  "--wait",
  "--wait-idle",
  "--for",
  "--split",
  "--window",
  "--ratio",
  "--model",
  "--effort",
  "--write-dir",
  "--mode",
  "--max-depth", "--parent", "--lease-id",
  "--session-id",
  "--transcript",
  "--host",
  "--server",
  "-H",
  "--as",
  "--alias",
  "--account",
  "--label",
  "--then",
  "--then-file",
  "--request",
  "--salt", "--project",
]);

const HYPHEN_VALUE_FLAGS = new Set(["--search"]);

function hasPreSeparatorJsonFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return false;
    if (HYPHEN_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg === "--json") return true;
  }
  return false;
}

function parseArgs(argv: readonly string[]): ParsedFlags {
  const positionals: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const flagName = arg.slice(0, eqIdx);
      const flagVal = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flagName) && !flagVal.trim()) {
        throw new Error(`Flag ${flagName} requires a non-empty value.`);
      }
      values.set(flagName, flagVal);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || (!HYPHEN_VALUE_FLAGS.has(arg) && next.startsWith("-") && next !== "-")) {
        throw new Error(`Flag ${arg} requires a value.`);
      }
      if (!next.trim()) throw new Error(`Flag ${arg} requires a non-empty value.`);
      values.set(arg, argv[++i]!);
      continue;
    }
    booleans.add(arg);
  }
  return { positionals, booleans, values };
}

// A session identifier comes from provider output. Never turn arbitrary
// metadata into terminal text or print a misleading partial identifier.
function sessionHint(id: unknown): string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id) && redactSecrets(id) === id
    ? ` (session=${id})` : "";
}

/**
 * Rex takes any word after --server for an address, so a misspelt name fails as a network error. Undefined when the
 * error is about something else, or the word is an address or a name Rex knows.
 */
function misspeltHost(argv: readonly string[], message: string): UnknownHostError | undefined {
  // Only what Rex said when it was asked for that server.
  if (!/^(?:Command failed:.*--server|rex \S+ failed)/.test(message) || !/no such host|could not resolve|name resolution|nodename nor servname|name or service not known/i.test(message)) return undefined;
  try {
    const end = argv.indexOf("--");
    const { values } = parseArgs(end === -1 ? argv.slice(1) : argv.slice(1, end));
    const host = (values.get("--host") ?? values.get("--server") ?? values.get("-H"))?.trim();
    if (!host || /[:/.]/.test(host) || ["local", "all"].includes(host.toLowerCase())) return undefined;
    const labels = (new CliRexClient().listHosts().hosts ?? []).map((entry) => entry.label);
    return labels.some((label) => label.toLowerCase() === host.toLowerCase()) ? undefined : new UnknownHostError(host, labels);
  } catch {
    return undefined;
  }
}

function ownVersion(): string {
  return (JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
}

function readPromptArg(flags: ParsedFlags, positionalStartIdx: number): string {
  const promptFile = flags.values.get("--prompt-file");
  if (promptFile) return requirePrompt(readFileSync(promptFile, "utf8").trim());
  const rest = flags.positionals.slice(positionalStartIdx);
  if ((rest.length === 1 && rest[0] === "-") || (!rest.length && !process.stdin.isTTY)) {
    return requirePrompt(readFileSync(0, "utf8").trim());
  }
  if (rest.length) return requirePrompt(rest.join(" ").trim());
  throw new Error("Missing prompt text (pass inline prompt, --prompt-file <path>, or `-` on stdin)");
}

function parseSecondsToMs(raw: string | undefined, defaultMs: number): number {
  if (!raw) return defaultMs;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.endsWith("ms")) return Math.max(500, Number(cleaned.slice(0, -2)));
  if (cleaned.endsWith("m")) return Math.max(1000, Number(cleaned.slice(0, -1)) * 60_000);
  if (cleaned.endsWith("s")) return Math.max(1000, Number(cleaned.slice(0, -1)) * 1000);
  return Math.max(1000, Number(cleaned) * 1000);
}

function parseSubagentPolicy(raw: string | undefined): SubagentPolicy {
  if (!raw) return "allow";
  if (raw === "allow" || raw === "encourage" || raw === "forbid") return raw;
  throw new Error(`Invalid --subagents value "${raw}" (expected allow | encourage | forbid)`);
}

function resolveLaunchPermissionProfile(opts: {
  readOnly: boolean;
  allowActions: boolean;
  dangerous: boolean;
  defaultProfile: PermissionProfile;
}): PermissionProfile {
  if (opts.dangerous && opts.readOnly) {
    throw new Error("Cannot combine --dangerous with --read-only.");
  }
  if (opts.dangerous) return "dangerous";
  if (opts.readOnly) return "read-only";
  if (opts.allowActions) return "default";
  return opts.defaultProfile;
}

const SIGN_IN_WORDS: Record<string, string> = {
  ok: "signed in",
  other: "ANOTHER SIGN-IN",
  signed_out: "not signed in",
  unrecorded: "signed in, not recorded",
  unchecked: "can't be checked",
  unknown: "CAN'T TELL WHO",
  unnamed: "no name",
};

/** `folders: false` for the question "which account am I on": the folder is in `--json` and in `account list`. */
function accountRows(
  rows: readonly { account: string | null; label: string | null; harness: string; home: string; state: string; signedInAs: string | null }[],
  folders = true,
): string {
  const cells = rows.map((row) => [
    row.harness,
    row.account ?? "-",
    row.label ?? "-",
    SIGN_IN_WORDS[row.state] +
      (row.state === "other" ? ` (${row.signedInAs ? `it is "${row.signedInAs}"` : "not one of your names"})` : "") +
      // A folder without a name that holds a sign-in with one: that is the plan in use there.
      (row.state === "unnamed" && row.signedInAs ? ` (signed in: "${row.signedInAs}")` : ""),
    ...(folders ? [row.home] : []),
  ]);
  const head = ["harness", "account", "label", "sign-in", ...(folders ? ["folder"] : [])];
  const widths = head.map((title, i) => Math.max(title.length, ...cells.map((cell) => cell[i]!.length)));
  return [head, ...cells].map((cell) => cell.map((value, i) => (i === cell.length - 1 ? value : value.padEnd(widths[i]!))).join("  ")).join("\n");
}

/** What to do about the rows that are not as recorded, in words under the table. The exit status is 1 then. */
function accountAdvice(
  rows: readonly { account: string | null; harness: string; home: string; state: string; signedInAs?: string | null; usual?: boolean; overriddenBy?: readonly string[] }[],
  /** The short answer to "which account am I on" leaves out what the longer list and the help explain. */
  brief = false,
): string {
  const lines: string[] = [];
  for (const row of rows.filter((one) => one.state === "other" && one.account)) {
    lines.push(
      `Somebody other than the recorded sign-in is signed in to ${row.harness} for "${row.account}". Nothing starts there until that is settled:`,
      `  sign in again with the account that belongs there: ${signInHint(row.harness, row.usual === true ? null : row.home)}`,
    );
    // A sign-in that already has a name can't get a second one, so adopting is no way out there.
    if (!row.signedInAs) lines.push(`  or, if the new sign-in is the one you want under this name: rex-agents account adopt ${row.account} ${row.harness}`);
  }
  for (const row of rows.filter((one) => one.state === "unknown" && one.account)) {
    lines.push(
      `Can't tell who is signed in to ${row.harness} for "${row.account}": its sign-in or what was recorded for it can't be used. Nothing starts there.`,
      `  sign in there again: ${signInHint(row.harness, row.usual === true ? null : row.home)}`,
      `  then record it: rex-agents account adopt ${row.account} ${row.harness}`,
    );
  }
  for (const row of rows.filter((one) => one.state === "unrecorded" && one.account)) {
    lines.push(`"${row.account}" has a ${row.harness} sign-in that was never recorded. Check it is the right one, then: rex-agents account adopt ${row.account} ${row.harness}`);
  }
  for (const row of rows.filter((one) => (one.overriddenBy?.length ?? 0) > 0)) {
    lines.push(
      `${row.overriddenBy!.join(", ")} is set in this shell. ${row.harness} started by hand here uses that instead of the account shown.` +
        " A peer that rex-agents starts on a named account whose sign-in is as recorded leaves it out.",
    );
  }
  const unchecked = [...new Set(rows.filter((row) => row.state === "unchecked").map((row) => row.harness))];
  if (unchecked.length && !brief) {
    lines.push(`can't be checked: ${unchecked.join(", ")} doesn't say who is signed in, so only its folder is known.`);
  }
  return lines.length ? `\n\n${lines.join("\n")}` : "";
}

/** What the note says and was not understood, in words for the screen. With it, nothing is called fine. */
function noteAdvice(): string {
  const trouble = noteTrouble();
  if (trouble.length === 0) return "";
  return (
    `\n\nThe note says things this version doesn't understand: ${trouble.join(", ")}.\n` +
    "They are left as they are. Until they are mended by hand, nothing starts from a folder that has no name here."
  );
}

/** What an account's folders share with the usual ones, in words. Only what is news gets a line of its own. */
function shareLines(found: ReturnType<typeof shareAccount>, all: boolean): string[] {
  const lines: string[] = [];
  // Folders are said the way people write them: from the home folder.
  const mine = homedir();
  const short = (path: string): string => (path === mine || path.startsWith(`${mine}/`) ? `~${path.slice(mine.length)}` : path);
  const rows = found.map((row) => ({ ...row, hub: short(row.hub), home: short(row.home) }));
  for (const row of rows) {
    const who = `"${row.account}" on ${row.harness}`;
    if (row.usual) {
      if (all) lines.push(`${who} is the usual folder itself (${row.hub}).`);
      continue;
    }
    const nothing = row.shared.length + row.own.length + row.diverged.length + row.absent.length + row.unfit.length + row.proposed.length + row.failed.length === 0;
    if (nothing) {
      if (all) lines.push(row.harness === "pi" ? `${who} shares nothing: who is signed in to Pi can't be checked, so its folder is kept apart.` : `${who} shares nothing: ${row.hub} is not there.`);
      continue;
    }
    if (all) lines.push(`${who} shares with ${row.hub}: ${row.shared.join(", ") || "nothing yet"}.`);
    if (row.mended.length) lines.push(`  linked again: ${row.mended.join(", ")}.`);
    if (row.hooks) lines.push(`${all ? "  " : `${who}: `}Codex asks once for each folder whether its hooks may run. What you answered for ${row.hub} now also stands for this folder; a hook you did not allow is still not allowed.`);
    // What a mend set aside and could not put back is said: somebody's save is in it.
    for (const kept of row.differs.filter((one) => one.includes(" kept as "))) lines.push(`${all ? "  " : `${who}: `}${kept}. Something saved there while it was being linked again: look at both.`);
    if (row.unfit.length) lines.push(`${all ? "  " : `${who}: `}not shared: ${row.unfit.join(", ")}. What stands under that name in ${row.hub} is not a folder or file of the usual kind, or leads back to that folder itself.`);
    if (row.failed.length) lines.push(`${all ? "  " : `${who}: `}could not be linked: ${row.failed.join(", ")} (${row.why}).`);
    if (row.own.length) lines.push(`${all ? "  " : `${who}: `}its own, not shared: ${row.own.join(", ")}. To share one, move it away from ${row.home} and run: rex-agents account share ${row.account}`);
    for (const name of row.diverged) {
      lines.push(
        `${all ? "  " : `${who}: `}${name} is no longer shared: something wrote a file of its own over the link, and it says something else than the usual one. ` +
          `Compare ${join(row.home, name.split(" ")[0]!)} with ${join(row.hub, name.split(" ")[0]!)} and decide which one to keep. Put that one in the usual folder as a file of its own (not a link), remove the other only after that, then run: rex-agents account share ${row.account}`,
      );
    }
  }
  return lines;
}

/** `rex-agents account ...`: names for sign-ins. Never starts, stops or signs in anything itself. */
function runAccountCommand(flags: ParsedFlags, jsonOut: boolean): void {
  const sub = flags.positionals[0] ?? "which";
  const name = flags.positionals[1];
  const harnesses = [...(flags.values.get("--harness")?.split(",") ?? []), ...flags.positionals.slice(2)].map((h) => h.trim()).filter(Boolean);
  const say = (value: unknown, plain: string) => console.log(jsonOut ? JSON.stringify(value, null, 2) : plain);
  // An option that a command doesn't take is refused. Ignoring one makes a command do more than was asked.
  const takes: Record<string, readonly string[]> = { which: ["--harness"], list: ["--harness"], ls: ["--harness"], add: ["--harness", "--label", "--usual"], adopt: ["--harness"], env: ["--harness"], share: ["--harness"], options: ["--harness"] };
  const given = [...["--harness", "--label"].filter((flag) => flags.values.has(flag)), ...(flags.booleans.has("--usual") ? ["--usual"] : [])];
  const refused = given.find((flag) => !(takes[sub] ?? []).includes(flag));
  if (refused) throw new Error(`account ${sub} doesn't take ${refused}. Nothing was changed.`);
  const only = <T extends { harness: string }>(rows: T[]): T[] => (harnesses.length ? rows.filter((row) => harnesses.includes(row.harness)) : rows);
  if (sub === "which") {
    const rows = only(whichAccounts());
    const nothing = rows.every((row) => row.state === "unnamed");
    const names = [...new Set(listProfiles().map((row) => row.account))];
    // Which sign-in a named usual folder holds is known from the note, so the hint can name the folder.
    const usual = new Set(listProfiles().filter((row) => row.usual).map((row) => `${row.harness}:${row.account}`));
    const advice = accountAdvice(rows.map((row) => ({ ...row, usual: usual.has(`${row.harness}:${row.account}`) })), true);
    // This answers for the shell it is asked in. Another of the names may not be as recorded: one line says so.
    const shown = new Set(rows.map((row) => `${row.harness}:${row.account}`));
    const elsewhere = [...new Set(listProfiles().filter((row) => ["other", "unknown"].includes(row.state) && !shown.has(`${row.harness}:${row.account}`)).map((row) => row.account))];
    const others = elsewhere.length ? `\n\nNot as recorded: ${elsewhere.map((one) => `"${one}"`).join(", ")}. See: rex-agents account list` : "";
    // What a peer started from this shell would do, where the lines above don't already say it.
    const said = new Set(["other", "unknown"]);
    const starts = rows.flatMap((row) => {
      const refused = row.peers.pane === "refused" || row.peers.headless === "refused";
      if (row.peers.headless === "key") {
        return [
          `A ${row.harness} peer started from this shell without a pane uses ${row.peers.keys.join(", ")}, not a sign-in.` +
            (row.peers.pane === "refused" ? " In a pane it is refused: a pane gets nothing from this shell." : ""),
        ];
      }
      return refused && !said.has(row.state) ? [`A ${row.harness} peer started from this shell is refused. ${row.peers.why ?? ""}`.trim()] : [];
    });
    if (rows.some((row) => row.peers.pane === "refused" || row.peers.headless === "refused")) process.exitCode = 1;
    say(
      { harnesses: rows },
      accountRows(rows, false) +
        (nothing && names.length === 0 && noteTrouble().length === 0 ? "\n\nNo accounts are named yet. Name what is signed in now: rex-agents account add company --usual" : "") +
        (nothing && names.length > 0 ? `\n\nThis shell is on folders without a name. Named: ${names.join(", ")}. See them with: rex-agents account list` : "") +
        advice +
        (starts.length ? `\n${advice ? "" : "\n"}${starts.join("\n")}` : "") +
        others +
        noteAdvice(),
    );
    if (noteTrouble().length > 0) process.exitCode = 1;
    if (rows.some((row) => row.state === "other" || row.state === "unknown")) process.exitCode = 1;
    return;
  }
  if (sub === "list" || sub === "ls") {
    const rows = only(listProfiles());
    const keyed = whichAccounts().filter((row) => row.overriddenBy.length > 0 && rows.some((one) => one.harness === row.harness));
    const keys = keyed.map((row) => `${row.overriddenBy.join(", ")} is set in this shell. ${row.harness} started by hand here uses that instead of a sign-in. A peer that rex-agents starts on a named account whose sign-in is as recorded leaves it out.`);
    const trouble = noteAdvice();
    if (trouble) process.exitCode = 1;
    // What a folder shares is said here only when it is news: something of its own, or a link written over.
    const shares = [...new Set(rows.map((row) => row.account))].flatMap((account) => {
      try {
        return shareAccount(account, harnesses, { dry: true });
      } catch {
        return [];
      }
    });
    const apart = shareLines(shares, false);
    say({ accounts: rows, shares, notUnderstood: noteTrouble() }, rows.length || trouble ? (rows.length ? accountRows(rows) : "No account in the note could be used.") + accountAdvice(rows) + (apart.length ? `\n\n${apart.join("\n")}` : "") + (keys.length ? `\n${keys.join("\n")}` : "") + trouble : "No accounts are named yet. Name what is signed in now: rex-agents account add company --usual");
    if (rows.some((row) => row.state === "other" || row.state === "unknown")) process.exitCode = 1;
    return;
  }
  if (sub === "add") {
    const rows = addAccount(name, { label: flags.values.get("--label"), harnesses, usual: flags.booleans.has("--usual") });
    const todo = rows.filter((row) => row.state === "signed_out");
    // With --usual a harness nobody is signed in to gets no name. Said, so it is not taken for a mistake.
    if (flags.booleans.has("--usual") && harnesses.length === 0) {
      for (const harness of ["claude", "codex"].filter((one) => !rows.some((row) => row.harness === one))) {
        process.stderr.write(`rex-agents: nobody is signed in to ${harness} in its usual folder, so it got no name. To name it anyway: rex-agents account add ${name} --usual --harness ${harness}\n`);
      }
    }
    const along = broughtAlong();
    let looked: ReturnType<typeof shareAccount> = [];
    try {
      looked = flags.booleans.has("--usual") ? [] : shareAccount(name, harnesses, { dry: true }).filter((row) => !row.usual);
    } catch {
      // A folder that is not one is said by the table above and by `account list`.
    }
    const fresh = looked.filter((row) => row.shared.length > 0);
    // Only what is linked is called shared, by its name. What was left out is said with the reason.
    const apart = looked.filter((row) => row.shared.length === 0 && row.proposed.length > 0).map((row) => row.harness);
    const short = looked.filter((row) => row.shared.length > 0 && row.proposed.length > 0);
    const came = (fresh.length
      ? `\n\nShared with the usual folders, so only the sign-in is the account's own:\n${fresh.map((row) => `  ${row.harness}: ${row.shared.join(", ")}`).join("\n")}\nSee: rex-agents account share ${name}` +
        short.map((row) => `\nNot linked yet on ${row.harness}: ${row.proposed.join(", ")}. Try: rex-agents account share ${name}`).join("") +
        along.filter((one) => one.seeded).map((one) =>
          `\nClaude keeps its MCP servers and trusted folders with the sign-in, so those were copied once: ${one.seeded!.servers.length} server${one.seeded!.servers.length === 1 ? "" : "s"}, ${one.seeded!.trusted} trusted folder${one.seeded!.trusted === 1 ? "" : "s"}.` +
          (one.seeded!.left.length ? ` Left out, because it carries a key of its own: ${one.seeded!.left.join(", ")}.` : "")).join("")
      : "") +
      (apart.length ? `\n\nThe ${apart.join(" and ")} folder${apart.length === 1 ? " was" : "s were"} there already with something in ${apart.length === 1 ? "it" : "them"}, so nothing was linked into ${apart.length === 1 ? "it" : "them"}. To share settings, skills and conversations: rex-agents account share ${name}` : "");
    say({ accounts: rows, shares: fresh, broughtAlong: along }, accountRows(rows) + came + (todo.length
      ? "\n\nSign in once in each folder, then record it:\n" + todo.map((row) => `  ${signInHint(row.harness, row.usual ? null : row.home)}`).join("\n") + `\n  rex-agents account adopt ${name}`
      : ""));
    return;
  }
  if (sub === "adopt") {
    const rows = adoptAccount(name, harnesses);
    say({ accounts: rows }, accountRows(rows) + accountAdvice(rows));
    // Nothing to record is not a success: the folders are there and nobody is signed in to them.
    const empty = rows.filter((row) => row.state === "signed_out");
    if (rows.length > 0 && empty.length === rows.filter((row) => row.state !== "unchecked").length && empty.length > 0) {
      process.stderr.write(`rex-agents: nobody is signed in for "${name}", so nothing was recorded. Sign in first: ${signInHint(empty[0]!.harness, empty[0]!.usual ? null : empty[0]!.home)}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "env") {
    const lines = accountShellLines(name, harnesses);
    // Beside the lines and never among them: a shell evaluates what is printed.
    for (const kept of harnesses.length ? [] : leftBehind(name)) {
      process.stderr.write(`rex-agents: "${name}" has no ${kept.harness} folder, so ${kept.harness} stays on "${kept.account}" in this shell.\n`);
    }
    for (const line of lines.filter((one) => /^unset [A-Z_]+$/.test(one) && !/(CONFIG_DIR|CODEX_HOME|AGENT_DIR)$/.test(one))) {
      process.stderr.write(`rex-agents: ${line.slice(6)} would be used instead of the account, so it is taken out of this shell.\n`);
    }
    say({ lines }, lines.join("\n"));
    return;
  }
  if (sub === "shell") {
    say({ function: ACCOUNT_SHELL_FUNCTION }, ACCOUNT_SHELL_FUNCTION);
    return;
  }
  if (sub === "options") {
    const { accounts, unnamed } = accountOptions();
    const shown = harnesses.length ? accounts.filter((row) => harnesses.includes(row.harness)) : accounts;
    // The name is what a command takes. What screens call the account is in `account list`, and in --json.
    const rows = [["harness", "account", "here", "ready", "conversations", "takes over"],
      ...shown.map((row) => [row.harness, row.account, row.here ? "yes" : "", row.ready ? "yes" : "NO", row.sharesConversations ? "shared" : "its own", row.takesOver ? "yes" : "ask first"])];
    const width = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
    const table = rows.map((row) => row.map((cell, column) => cell.padEnd(width[column]!)).join("  ").trimEnd()).join("\n");
    const why = shown.filter((row) => !row.ready && row.why).map((row) => `${row.harness} ${row.account}: ${row.why}`);
    // What the note says and this version doesn't understand is said here as in the list: an account may be in it.
    const trouble = noteAdvice();
    if (trouble) process.exitCode = 1;
    const loose = (harnesses.length ? unnamed.filter((row) => harnesses.includes(row.harness)) : unnamed).map((row) =>
      row.usual
        ? `Somebody is signed in to ${row.harness} in its usual folder, and that sign-in has no name. Name it: rex-agents account add NAME --usual --harness ${row.harness}`
        : `Somebody is signed in to ${row.harness} in ${row.folder}, and that sign-in has no name. Name it: rex-agents account add ${basename(row.folder)} --harness ${row.harness}, then: rex-agents account adopt ${basename(row.folder)} ${row.harness}`);
    say({ accounts: shown, unnamed: harnesses.length ? unnamed.filter((row) => harnesses.includes(row.harness)) : unnamed, notUnderstood: noteTrouble() }, shown.length || loose.length
      ? [shown.length ? table : "No accounts are named yet.", ...(why.length ? ["", ...why] : []), ...(loose.length ? ["", ...loose] : []),
        "", "ready: its recorded sign-in is the one in its folder. takes over: you allowed agents to move their own work there without asking."].join("\n") + trouble
      : trouble ? `No account in the note could be used.${trouble}` : "No accounts are named yet. Name what is signed in now: rex-agents account add company --usual");
    return;
  }
  if (sub === "takeover") {
    // "on" is asked for at a terminal, before this is reached. Taking the word back needs no asking.
    if (!name || flags.positionals[2] !== "off" || flags.positionals.length > 3) throw new Error("account takeover takes a name and on or off: rex-agents account takeover NAME on. Nothing was changed.");
    setTakesOver(name, false);
    say({ account: name, takesOver: false }, `Agents ask before moving anything to "${name}" again.`);
    return;
  }
  if (sub === "share") {
    // Links what is shared, again where a link was written over by the same words. Never replaces anything.
    const rows = shareAccount(name, harnesses);
    if (rows.length === 0) throw new Error(`"${name}" has no folder on ${harnesses.length ? harnesses.join(", ") : "any harness"} yet.`);
    say({ shares: rows }, shareLines(rows, true).join("\n"));
    if (rows.some((row) => row.diverged.length > 0)) process.exitCode = 1;
    return;
  }
  if (sub === "rm" || sub === "remove") {
    // One name at a time, and all of it: a second word is not a harness to forget alone.
    if (flags.positionals.length > 2) throw new Error(`account rm takes one name and forgets it on every harness. "${flags.positionals.slice(2).join(" ")}" was not expected. Nothing was changed.`);
    const kept = removeAccount(name);
    say({ removed: name, kept }, `Forgot "${name}".` + (kept.length ? ` Its folders and sign-ins are still there:\n${kept.map((home) => `  ${home}`).join("\n")}` : ""));
    return;
  }
  throw new Error(`Unknown account command "${sub}". See rex-agents account --help.`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as {
      version?: string;
    };
    console.log(pkg.version ?? "0.0.0");
    return;
  }
  const subArgv = argv.slice(1);
  let jsonOut = hasPreSeparatorJsonFlag(subArgv);
  try {
    if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help" || cmd === "manual") {
      console.log(terminalText(help(subArgv[0], cmd === "manual", !subArgv[0] || subArgv[0] === "hosts" ? knownMachines() : "")));
      return;
    }
    const flags = parseArgs(subArgv);
    jsonOut = flags.booleans.has("--json");
    if (flags.booleans.has("-h") || flags.booleans.has("--help")) {
      console.log(terminalText(help(cmd)));
      return;
    }
    validateFlags(cmd, flags.values, flags.booleans, VALUE_FLAGS);
    const has = (flag: string) => flags.booleans.has(flag) || flags.values.has(flag);
    const writeDir = flags.values.get("--write-dir");
    const permissions = ["--dangerous", "--read-only", "--allow-actions"].filter(has);
    const conflicts = [...permissions, ...["--host", "--server", "-H"].filter(has)];
    if (writeDir !== undefined && conflicts.length) {
      throw new Error(`--write-dir is local and conflicts with ${conflicts.join(", ")}.`);
    }
    const mode = flags.values.get("--mode");
    if (mode && (!["pane", "headless"].includes(mode) || (mode === "pane" && has("--headless")))) {
      throw new Error("Use --mode pane or --mode headless. --headless conflicts with --mode pane.");
    }
    const headless = mode === "headless" || has("--headless");
    if (headless && has("--keep")) throw new Error("--keep requires pane mode.");
    if (has("--account") && ["--host", "--server", "-H"].some(has)) {
      throw new Error("--account starts local peers only. Accounts are folders on this machine.");
    }
    if (has("--as-is") && ["--host", "--server", "-H"].some(has)) {
      throw new Error("--as-is is about account folders on this machine. It doesn't apply to another host.");
    }
    if (permissions.length > 1) {
      throw new Error(`Cannot combine ${permissions[0]} with ${permissions.slice(1).join(" or ")}. Choose one permission option.`);
    }
    if (cmd === "ask" && flags.positionals[0]) {
      const fresh = flags.positionals[0].startsWith("new:");
      const invalid = (fresh ? ["--session", "-s", "--wait-idle", "--max-depth", "--parent", "--lease-id", "--allow-privileged-target"]
        : ["--model", "--effort", "--write-dir", "--account", "--as-is", "--mode", "--headless", "--keep", "--dangerous"]).find(has);
      if (invalid) throw new Error(`${invalid} applies only to ${fresh ? "existing panes" : "new:<harness> launches"}.`);
    }
    if (cmd === "spawn" && has("--split") && (has("--session") || has("-s") || has("--window"))) {
      throw new Error("--split targets the caller and conflicts with --session and --window.");
    }
    if (has("--ratio") && !has("--split")) throw new Error("--ratio requires --split.");
    if (cmd === "adapters") {
      if (flags.positionals.length && !subArgv.includes("--")) throw new Error("Use adapters --check FILE to validate a manifest.");
      const path = flags.values.get("--check");
      if (path) {
        const result = checkAdapterFile(path);
        if (jsonOut) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(terminalFields(`${result.id} manifest valid`, [
            `executable=${result.installed ? "found" : "missing"}`, `interactive=${result.interactive}`,
            `headless=${result.headless}`, `composer=${result.composer}`,
          ]));
          for (const warning of result.warnings) console.error("Warning: " + warning);
        }
        return;
      }
    }
    const registry = new AdapterRegistry();
    if (cmd === "adapters") {
      const items = registry.list().map((a) => {
        const bin = a.resolveBinary();
        const declaredDangerous = a.capabilities.dangerousMode;
        const effectiveDangerous = declaredDangerous
          ? (() => {
              const resolvedInteractive = resolveDangerousModeFlags({
                adapterId: a.id,
                defaultFlags: declaredDangerous.interactiveFlags,
              });
              const resolvedHeadless = resolveDangerousModeFlags({
                adapterId: a.id,
                defaultFlags: () => (bin && a.defaultHeadlessDangerousFlags?.(bin, process.env)) ?? declaredDangerous.headlessFlags,
              });
              return {
                ...declaredDangerous,
                enforced: resolvedInteractive.flags.length > 0 || resolvedHeadless.flags.length > 0,
                interactiveFlags: resolvedInteractive.flags,
                headlessFlags: resolvedHeadless.flags,
                source: resolvedInteractive.source,
              };
            })()
          : {
              supported: false,
              enforced: false,
              interactiveFlags: [] as readonly string[],
              headlessFlags: [] as readonly string[],
              summary: "Adapter does not declare --dangerous mode support.",
              envOverrideVar: getDangerousArgsEnvVar(a.id),
              source: "unsupported" as const,
            };
        return {
          id: a.id,
          displayName: a.displayName,
          aliases: a.aliases,
          installed: Boolean(bin),
          executable: bin ? [bin.executable, ...bin.prefixArgs].join(" ") : null,
          capabilities: {
            ...a.capabilities,
            dangerousMode: effectiveDangerous,
          },
        };
      });
      if (jsonOut) {
        console.log(JSON.stringify({ adapters: items, warnings: registry.warnings }, null, 2));
      } else {
        for (const warning of registry.warnings) console.error("Warning: " + warning);
        for (const it of items) {
          const dm = it.capabilities.dangerousMode;
          const dmLabel = dm.interactiveFlags.length > 0 ? dm.interactiveFlags.join(" ") : "(none/override)";
          const c = it.capabilities;
          const status = it.installed ? "installed" : "missing";
          const header = process.stdout.columns
            ? `${it.id}  ${it.displayName}  (${status})`
            : `${it.id.padEnd(10)} | ${it.displayName.padEnd(16)} | ${status.padEnd(9)}`;
          console.log(terminalFields(header, [
            `interactive=${c.interactiveTui}`, `headless=${c.headlessExec}`,
            `osc7501=${c.osc7501Support}`, `tx=${c.structuredTranscript}`,
            `subagents=${c.subagents.supported}`, `effort=${c.effortLevels?.join(",") ?? "-"}`,
            `write-dir=${c.writeDirectory ? "local" : "-"}`, `dangerous=${dmLabel}`,
          ]));
        }
      }
      return;
    }

    if (cmd === "setup") {
      const res = runSetup(registry, {
        dryRun: flags.booleans.has("--dry-run"),
        force: flags.booleans.has("--force"),
        cliLauncherHint: process.argv[1],
      });
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const act of res.actions) console.log(`• ${act}`);
        if (res.piExtensionStatus.hint) console.log(`• Pi: ${res.piExtensionStatus.hint}`);
      }
      return;
    }

    if (cmd === "status") {
      const res = inspectSetupStatus(registry);
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const t of res.targets) {
          console.log(`${t.status.padEnd(24)} ${t.targetDir} (${t.harnesses.join(", ")})`);
        }
        console.log(`pi-extension             ${res.piExtensionStatus.status}`);
      }
      return;
    }

    if (cmd === "remove") {
      const res = runRemove(registry, { dryRun: flags.booleans.has("--dry-run") });
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const r of res.removed) console.log(`removed ${r}`);
        for (const s of res.skipped) console.log(`skipped ${s}`);
      }
      return;
    }

    if (flags.booleans.has("--host") || flags.booleans.has("--server") || flags.booleans.has("-H")) {
      throw new Error("Flag --host / --server / -H requires a Rex host label or address.");
    }
    const rawHostOpt = flags.values.get("--host") ?? flags.values.get("--server") ?? flags.values.get("-H");
    if (rawHostOpt !== undefined && !rawHostOpt.trim()) {
      throw new Error("Flag --host / --server / -H requires a non-empty Rex host label or address.");
    }
    const hostOpt = rawHostOpt?.trim();
    if (hostOpt?.toLowerCase() === "all" && cmd !== "list") {
      throw new Error(
        `\`${cmd}\` targets one Rex server at a time; pass a specific --host <label> or omit --host.`,
      );
    }
    const defaultHost = hostOpt && hostOpt.toLowerCase() !== "all" ? hostOpt : undefined;

    if (cmd === "doctor") {
      const rep = runDoctor(registry, process.env, defaultHost);
      if (jsonOut) {
        console.log(JSON.stringify(rep, null, 2));
      } else {
        console.log(`Rex CLI:        ${rep.rex.found ? rep.rex.binaryPath : "MISSING"}`);
        console.log(
          `Rex Server:     ${rep.rex.serverConnected ? `connected (${rep.rex.rexVersion ?? "unknown"}, api_rev=${rep.rex.apiRevision ?? "?"})` : `NOT CONNECTED (${rep.rex.error ?? ""})`}`,
        );
        console.log(`Pane delivery:  ${rep.rex.deliverySupported ? "supported (paste + Enter)" : `UNAVAILABLE (${rep.rex.error ?? "Rex unavailable"})`}`);
        console.log(`Current Pane:   ${rep.rex.currentBlockId ?? "(outside Rex)"}`);
        console.log(`State Dir:      ${rep.stateDir.path} (mode ${rep.stateDir.modeOctal})`);
        console.log("\nHarnesses:");
        for (const h of rep.harnesses) {
          console.log(
            `  ${h.installed ? "✓" : "○"} ${h.id.padEnd(10)} ${h.displayName.padEnd(16)} ${h.executable ?? "(not installed)"}`,
          );
        }
        console.log("\nSkill Targets:");
        for (const t of rep.setup.targets) {
          console.log(`  ${t.status === "installed" || t.status === "provided_by_marketplace" ? "✓" : "!"} ${t.targetDir} -> ${t.status}`);
        }
        if (rep.warnings.length > 0) {
          console.log("\nWarnings:");
          for (const w of rep.warnings) console.log(`  ! ${w}`);
        }
      }
      process.exitCode = rep.ok ? 0 : 1;
      return;
    }

    if (cmd === "register-session") {
      const blockId = process.env.REX_BLOCK?.trim();
      const harness = flags.values.get("--harness");
      const sessionId = flags.values.get("--session-id");
      if (blockId && harness && sessionId) {
        registerPaneSession({
          blockId,
          pid: process.ppid,
          harness,
          sessionId,
          transcriptPath: flags.values.get("--transcript"),
          cwd: flags.values.get("--cwd") ?? flags.values.get("-c") ?? process.cwd(),
        });
      }
      return;
    }

    if (cmd === "result") {
      const reqId = flags.positionals[0];
      if (!reqId) throw new Error("Usage: rex-agents result <request_id>");
      const out = getPeerRequestResult(reqId, {
        redact: !flags.booleans.has("--raw-unredacted"),
      });
      if (jsonOut) {
        console.log(JSON.stringify(out, null, 2));
      } else if (out.framedReply) {
        console.log(out.framedReply);
      } else {
        console.log(`Request ${out.requestId}: status=${out.status}${out.error ? ` (${out.error})` : ""}`);
      }
      return;
    }

    const rexCache = new Map<string | undefined, CliRexClient>();
    const getLocalRex = (): CliRexClient => {
      let inst = rexCache.get(undefined);
      if (!inst) {
        inst = new CliRexClient({ server: undefined });
        rexCache.set(undefined, inst);
      }
      return inst;
    };
    const getRex = (serverOverride?: string): CliRexClient => {
      const effectiveServer = serverOverride ?? defaultHost;
      if (effectiveServer === undefined) return getLocalRex();
      let inst = rexCache.get(effectiveServer);
      if (!inst) {
        inst = new CliRexClient({ server: effectiveServer });
        rexCache.set(effectiveServer, inst);
      }
      return inst;
    };

    if (cmd === "mcp") {
      if (flags.booleans.has("--print-config")) {
        console.log(JSON.stringify(buildMcpClientConfigSnippet("rex-agents", { host: defaultHost }), null, 2));
        return;
      }
      const pkg = JSON.parse(readFileSync(join(resolvePackageRoot(), "package.json"), "utf8")) as {
        version?: string;
      };
      await runMcpStdioServer({
        registry,
        getRex: (srv) => getRex(srv),
        getLocalRex,
        defaultHost,
        version: pkg.version ?? "0.0.0",
      });
      return;
    }

    if (cmd === "hosts") {
      const [first, ...words] = flags.positionals;
      if (first === "describe") {
        if (!words.length) throw new Error('Usage: rex-agents hosts describe "What this machine is for". An empty text "" takes it away.');
        const card = await describeMachine(words.join(" ").trim());
        console.log(jsonOut ? JSON.stringify(card, null, 2)
          : card.purpose ? `Saved for this machine: "${card.purpose}"\nThe others show it the next time they look.` : "This machine has no description now.");
        return;
      }
      if (words.length || first?.trim() === "" || (first && flags.booleans.has("--here"))) throw new Error("hosts takes one machine's name, or --here, or neither for all of them.");
      const localRex = getLocalRex();
      const about = { registry, toolVersion: ownVersion(), agents: () => localAgents(localRex, registry) };
      const salt = flags.values.get("--salt");
      const project = flags.values.get("--project");
      if (flags.booleans.has("--here")) {
        const report = await readThisMachine({ ...about, full: flags.booleans.has("--full"), ...(salt ? { salt } : {}), ...(project ? { project } : {}) });
        console.log(jsonOut ? JSON.stringify(report) : hostText({
          label: "local", thisMachine: true, state: "up", endpoints: [], report, seenAt: report.takenAt }, null));
        return;
      }
      if (flags.booleans.has("--full") || salt || project) throw new Error("--full, --salt and --project go with --here. For another machine: rex-agents hosts NAME");
      const list = localRex.listHosts();
      const cli = join(resolvePackageRoot(), "dist", "src", "cli.js");
      const { machines, self } = await readHosts(localRex, {
        hosts: list.hosts ?? [],
        // Looked at closely, a machine is compared with this one: which logins are the same.
        self: (mark) => readThisMachineApart({ ...about, cli, full: first !== undefined, salt: mark }),
        ...(first ? { only: first, project: currentProject() } : {}),
      });
      if (jsonOut) {
        const who = localRex.whoami();
        console.log(JSON.stringify({
          local: { hostId: who.host_id, serverInstanceId: who.instance_id, rexVersion: who.rex_version, endpoint: who.endpoint },
          ...list,
          machines: machines.map((view) => ({ ...view, report: forAgents(view.report) })),
          ...(first ? { thisMachine: forAgents(self) } : {}),
        }, null, 2));
      } else {
        console.log(terminalText(first ? machines.map((view) => hostText(view, self)).join("\n\n") : hostsText(machines)));
      }
      if (first && machines.every((view) => view.state === "away")) process.exitCode = 1;
      return;
    }

    if (cmd === "account" && flags.positionals[0] === "move") {
      const stray = ["--harness", "--label"].find((flag) => flags.values.has(flag)) ?? (flags.booleans.has("--usual") ? "--usual" : undefined);
      if (stray) throw new Error(`account move doesn't take ${stray}. Nothing was changed.`);
      const thenFile = flags.values.get("--then-file");
      let then = flags.values.get("--then");
      if (then !== undefined && thenFile) throw new Error("Give what to go on with once: --then TEXT or --then-file FILE, not both. Nothing was changed.");
      if (then === undefined && thenFile) {
        try {
          then = readFileSync(thenFile, "utf8");
        } catch {
          throw new Error(`${thenFile} can't be read, so there is nothing to tell the new tab. Nothing was changed.`);
        }
      }
      if (flags.booleans.has("--status")) {
        const block = flags.positionals[1] ?? (process.env.REX_BLOCK?.trim() || getRex().whoami().block_id);
        const status = block ? readMoveStatus(block) : null;
        const told = status?.told === false ? ` What to go on with was not sent there (${String(status.note)}). Look at that tab before you type it yourself: it may stand in the input box, unsent.` : "";
        console.log(jsonOut ? JSON.stringify(status, null, 2) : !status ? "No move of its own was asked for in this pane."
          : status.state === "waiting" ? `Waiting for this pane to come to rest, then its conversation moves to "${String(status.account)}".`
          : status.state === "unverified" ? String(status.note)
          : status.state === "moved" ? `Moved to "${String(status.account)}" in ${String(status.to)}.${told}`
          : status.state === "diverged" ? `Copied to "${String(status.account)}" in ${String(status.to)}, but something was said here after the copy was made, and that is not in it.${told}`
          : status.state === "moving" ? `Moving to "${String(status.account)}" now.`
          : status.state === "interrupted" ? String(status.why)
          : `Not moved: ${String(status.why)}`);
        if (status && !["waiting", "moving", "moved"].includes(String(status.state))) process.exitCode = 1;
        return;
      }
      const forSelf = flags.booleans.has("--self") || flags.booleans.has("--waiter");
      const notHere = forSelf ? ["--lease-id", "--allow-cross-repo"].find((flag) => flags.values.has(flag) || flags.booleans.has(flag)) ?? (flags.booleans.has("--close") ? "--close" : undefined) : undefined;
      if (notHere) throw new Error(`${notHere} doesn't go with --self: an agent's own pane is never closed by its move, and needs no lease. Nothing was changed.`);
      if (flags.booleans.has("--self")) {
        const [, account, ...extra] = flags.positionals;
        if (!account || extra.length > 0) throw new Error("account move --self takes the account: rex-agents account move --self NAME [--then TEXT]. Nothing was changed.");
        const queued = queueSelfMove(getRex(), registry, { account, then, waitSeconds: flags.values.has("--wait") ? Number(flags.values.get("--wait")) : undefined, cli: fileURLToPath(import.meta.url) });
        console.log(jsonOut ? JSON.stringify(queued, null, 2) : [
          `Asked for, not done yet. This conversation moves to "${queued.account}" as soon as this pane waits for a prompt with nothing typed${then?.trim() ? ", and the new tab is told what to go on with" : ""}.`,
          "End your turn now: nothing moves while you work. Stop or finish background work first, it does not move along.",
          `It gives up after ${Math.round(queued.waitSeconds / 60)} minutes. How it went: rex-agents account move --status`,
        ].join("\n"));
        return;
      }
      if (flags.booleans.has("--waiter")) {
        // Started by --self, for the one request it wrote. Without that request it does nothing.
        const [, block] = flags.positionals;
        const requestId = flags.values.get("--request");
        if (!block || !requestId || then !== undefined || !isMoveRequest(block, requestId)) {
          throw new Error("A waiter runs only for a move that was asked for with: rex-agents account move --self NAME. Nothing was changed.");
        }
        const done = await waitAndMove(getRex(), registry, { blockId: block, requestId, claim: true });
        console.log(JSON.stringify(done));
        return;
      }
      if (then !== undefined) throw new Error("--then goes with --self. Nothing was changed.");
      const [, target, name, ...more] = flags.positionals;
      if (!target || !name || more.length > 0) {
        throw new Error("account move takes the pane and the account: rex-agents account move TARGET NAME. Nothing was changed.");
      }
      if (hostOpt) throw new Error("account move works on this machine only. Accounts are folders on this machine. Nothing was changed.");
      const moved = await moveToAccount(getRex(), registry, {
        target,
        account: name,
        close: flags.booleans.has("--close"),
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        leaseId: flags.values.get("--lease-id"),
      });
      const names = moved.to.aliases.map((alias) => `@${alias}`).join(", ");
      const old = moved.oldPane === "closed"
        ? "The pane it came from is closed."
        : `The pane it came from (${moved.from.blockId}) is still open${moved.from.account ? ` on "${moved.from.account}"` : ""}. ${moved.oldPaneNote ?? ""} What is said there from now on is not in the copy.`.replace(/\s+/g, " ");
      console.log(jsonOut ? JSON.stringify(moved, null, 2) : !moved.verified ? moved.oldPaneNote! : [
        `The conversation continues on "${moved.to.account}" in ${moved.to.blockId}${names ? ` (${names})` : ""}.`,
        ...(moved.answered ? [moved.answered] : []),
        "Its first reply there reads the whole conversation again, at that account's cost.",
        old,
      ].join("\n"));
      if (!moved.verified) process.exitCode = 1;
      return;
    }

    if (cmd === "account" && flags.positionals[0] === "takeover" && flags.positionals[2] === "on" && flags.positionals.length === 3) {
      // This is the person's word, so a person gives it: at a terminal, by typing the account's name. A command
      // run by an agent has no terminal to be asked at. It is a threshold, not a lock: whoever can write the
      // person's files can write this one too.
      const name = flags.positionals[1]!;
      // The word is for the account, on every harness it has. An option that reads as if it narrowed that is
      // refused, not left out in silence.
      const extra = [...flags.values.keys(), ...flags.booleans].find((flag) => flag !== "--json");
      if (extra) throw new Error(`account takeover doesn't take ${extra}: the word is for the account on every harness it has. Nothing was changed.`);
      // A terminal is not yet a person: an agent's shell can have one. So the programs this command was started
      // from are looked at too, and one of them being a coding agent is a no.
      const agent = startedByAnAgent();
      if (!process.stdin.isTTY || !process.stdout.isTTY || agent) {
        throw new Error(
          `Only a person at a terminal can allow that. Type it yourself in a terminal: rex-agents account takeover ${name} on. Nothing was changed.` +
            (process.env.REX_BLOCK ? " If you are an agent: ask the user, and do not look for another way." : ""),
        );
      }
      const { createInterface } = await import("node:readline/promises");
      const ask = createInterface({ input: process.stdin, output: process.stdout });
      let typed: string;
      try {
        typed = (await ask.question(`Agents on this machine will be able to move their own work to "${name}" without asking, and spend that plan.\nA conversation they move there is copied to that account with all its history, whichever account started it.\nType the account's name to allow it: `)).trim();
      } finally {
        ask.close();
      }
      if (typed !== name) throw new Error("That is not the account's name. Nothing was changed.");
      setTakesOver(name, true);
      console.log(`Agents may now move their own work to "${name}" without asking, when the account they run on is running out. Take it back with: rex-agents account takeover ${name} off`);
      return;
    }

    if (cmd === "account") {
      runAccountCommand(flags, jsonOut);
      return;
    }

    if (cmd === "alias") {
      const sub = flags.positionals[0] ?? "list";
      if (hostOpt?.toLowerCase() === "all") {
        throw new Error("`alias` targets one Rex server at a time; pass a specific --host <label> or omit --host.");
      }
      const rex = getRex();
      const who = rex.whoami();

      if (sub === "list" || sub === "ls") {
        const aliases = listPaneAliases({ serverInstanceId: who.instance_id });
        if (jsonOut) {
          console.log(JSON.stringify({ aliases }, null, 2));
        } else if (aliases.length === 0) {
          console.log("No pane aliases registered on this Rex server.");
        } else {
          for (const a of aliases) {
            console.log(
              `@${a.alias.padEnd(16)} -> ${a.blockId}${a.harness ? ` (${a.harness})` : ""}${a.server ? ` [host=${a.server}]` : ""}`,
            );
          }
        }
        return;
      }

      if (sub === "rm" || sub === "remove" || sub === "delete") {
        const rawName = flags.positionals[1];
        if (!rawName) throw new Error("Usage: rex-agents alias rm <@name>");
        const normalized = normalizeAliasName(rawName);
        const removed = await removePaneAlias(normalized, { serverInstanceId: who.instance_id });
        if (jsonOut) {
          console.log(JSON.stringify({ alias: normalized, removed }, null, 2));
        } else {
          console.log(removed ? `Removed alias @${normalized}` : `Alias @${normalized} was not set`);
        }
        return;
      }

      if (sub === "set") {
        const rawName = flags.positionals[1];
        if (!rawName) throw new Error("Usage: rex-agents alias set <@name> [target|self]");
        const target = flags.positionals[2] ?? "self";
        let blockId: string;
        let harness: string | undefined;
        if (target === "self") {
          if (!isRexClientSameAsLocal(rex, who)) {
            throw new Error("Cannot alias `self` on a remote host; pass an explicit target block_id or window label.");
          }
          const selfBlock = process.env.REX_BLOCK?.trim() || who.block_id;
          if (!selfBlock) {
            throw new Error("Not running inside an active Rex pane ($REX_BLOCK); pass an explicit target.");
          }
          blockId = selfBlock;
        } else {
          const disc = discoverAgents(rex, registry, {
            sessionId: "all",
            allowCrossRepo: true,
            includeSelf: true,
          });
          const strippedTarget = target.startsWith("block:") ? target.slice(6) : target;
          const selfMatch = disc.agents.find(
            (a) => a.isCaller && (a.blockId === target || a.blockId === strippedTarget),
          );
          if (selfMatch) {
            blockId = selfMatch.blockId;
            harness = selfMatch.harness;
          } else {
            const peer = resolveTargetPeer(disc, registry, target);
            blockId = peer.blockId;
            harness = peer.harness;
          }
        }
        const record = await setPaneAlias({
          alias: rawName,
          blockId,
          serverInstanceId: who.instance_id,
          hostId: who.host_id,
          server: rex.server,
          harness,
        });
        if (jsonOut) {
          console.log(JSON.stringify({ record }, null, 2));
        } else {
          console.log(`Aliased @${record.alias} -> ${record.blockId}${record.harness ? ` (${record.harness})` : ""}`);
        }
        return;
      }

      throw new Error(`Unknown alias subcommand "${sub}". Use: set, list, rm`);
    }

    if (cmd === "leases") {
      const who = getRex().whoami();
      const leases = listActiveLeases({ serverInstanceId: who.instance_id });
      if (jsonOut) {
        console.log(JSON.stringify({ leases }, null, 2));
      } else if (leases.length === 0) {
        console.log("No active rex-agents leases.");
      } else {
        for (const l of leases) {
          console.log(
            `${l.leaseId} | ${l.blockId ?? "(creating)"} | ${l.harness} | status=${l.status} | ephemeral=${l.ephemeral} | cwd=${l.cwd}`,
          );
        }
      }
      return;
    }

    if (cmd === "list") {
      const discoverOpts = {
        sessionId: flags.values.get("--session") ?? flags.values.get("-s") ?? "all",
        harnessFilter: flags.values.get("--harness"),
        cwdFilter: flags.values.get("--cwd") ?? flags.values.get("-c"),
        idleOnly: flags.booleans.has("--idle-only"),
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        allowSiblingWorktrees: true,
        includeSelf: true,
      };
      const isAllHosts = hostOpt?.toLowerCase() === "all";
      const res = isAllHosts
        ? discoverAgentsAcrossHosts(getRex(), registry, discoverOpts)
        : discoverAgents(getRex(), registry, discoverOpts);
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (res.agents.length === 0) {
          const wider = [flags.booleans.has("--allow-cross-repo") ? "" : "--allow-cross-repo for other repositories", hostOpt ? "" : "--host all for other machines"].filter(Boolean);
          const where = isAllHosts ? "on any machine" : hostOpt ? `on ${hostOpt}` : "on this machine";
          console.log(flags.booleans.has("--allow-cross-repo")
            ? `No agents found ${where}.${wider.length ? ` Pass ${wider.join(" or ")}.` : ""}`
            : `No agent panes found in current repository scope. (Pass ${wider.join(" or ")}.)`);
        } else {
          for (const a of res.agents) {
            const aliasTag = a.aliases && a.aliases.length > 0 ? ` [${a.aliases.map((al) => `@${al}`).join(",")}]` : "";
            const hostTag = a.server ? ` [host=${a.server}]` : "";
            const tag = a.isCaller ? " [SELF]" : a.lease ? ` [LEASED:${a.lease.leaseId}]` : "";
            console.log(
              `${a.blockId} | ${a.harness.padEnd(8)} | state=${a.state.padEnd(7)} | tab="${a.windowLabel}" | tx=${a.transcript.confidence} | priv=${a.privilege} | cwd=${a.cwd}${aliasTag}${hostTag}${tag}`,
            );
            if (a.title || a.statusMessage) {
              console.log(`    ${[a.title, a.statusMessage].filter(Boolean).join(" — ")}`);
            }
          }
        }
        if (res.hiddenDirectory?.length) {
          const names = res.hiddenDirectory.map((p) => `${p.harness}${"host" in p && p.host ? ` on ${sanitizeSingleLine(String(p.host), 60)}` : ""}${p.leaseId ? ` (yours, ${p.blockId})` : ""}`);
          const reachable = res.hiddenDirectory.some((p) => "byName" in p && p.byName) ? " One that is yours can be asked or read by its ID or its name as it is." : "";
          console.error(`Left out, because the folder can't be seen: ${names.join(", ")}. To see them, ${flags.booleans.has("--allow-cross-repo") ? "leave out --cwd" : "pass --allow-cross-repo and no --cwd"}.${reachable}`);
        }
        if ("hostWarnings" in res) for (const { host, warning } of res.hostWarnings) console.error(`Warning: ${host}: ${warning}`);
        if ("hostErrors" in res && res.hostErrors.length > 0) {
          for (const he of res.hostErrors) {
            console.error(`Warning: host "${he.host}" unreachable or gave no list (${he.error})`);
          }
        }
      }
      return;
    }

    if (cmd === "peek") {
      const target = flags.positionals[0];
      if (!target) throw new Error("Usage: rex-agents peek <target> [--turns N] [--search REGEX]");
      const res = peekPeer(getRex(), registry, {
        target,
        maxTurns: flags.values.get("--turns") ? Number(flags.values.get("--turns")) : 6,
        searchRegex: flags.values.get("--search"),
        cwdFilter: flags.values.get("--cwd") ?? flags.values.get("-c"),
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        allowScreenFallback: flags.booleans.has("--allow-screen") ? true : undefined,
        redact: !flags.booleans.has("--raw-unredacted"),
        sessionId: flags.values.get("--session") ?? flags.values.get("-s") ?? "all",
      });
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.framedOutput);
      }
      return;
    }

    if (cmd === "wait") {
      const reqId = flags.positionals[0];
      if (!reqId) throw new Error("Usage: rex-agents wait <request_id> [--for <sec>]");
      const out = await waitForPeerRequest(getRex(), registry, reqId, {
        waitMs: parseSecondsToMs(flags.values.get("--for") ?? flags.values.get("--wait"), 180_000),
        redact: !flags.booleans.has("--raw-unredacted"),
      });
      if (jsonOut) {
        console.log(JSON.stringify(out, null, 2));
      } else if (out.framedReply) {
        console.log(out.framedReply);
      } else {
        console.log(
          `Request ${out.requestId}: status=${out.status}${out.error ? ` — ${out.error}` : ""}${out.resumeCommand ? `\nResume with: ${out.resumeCommand}` : ""}`,
        );
      }
      if (out.status === "failed" || out.status === "blocked" || out.status === "timed_out") {
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === "ask") {
      const target = flags.positionals[0];
      if (!target) throw new Error("Usage: rex-agents ask <target|new:harness> <prompt>");
      const prompt = readPromptArg(flags, 1);
      const subagents = parseSubagentPolicy(flags.values.get("--subagents"));
      const allowActions = flags.booleans.has("--allow-actions");
      const explicitReadOnly = flags.booleans.has("--read-only");
      const dangerous = flags.booleans.has("--dangerous");
      const waitMs = parseSecondsToMs(flags.values.get("--wait"), 240_000);
      const redact = !flags.booleans.has("--raw-unredacted");

      // Support `ask new:<harness> "<prompt>"` (visible unfocused pane by default, or --headless)!
      if (target.startsWith("new:")) {
        const harnessName = target.slice(4).trim();
        const permissionProfile = resolveLaunchPermissionProfile({
          readOnly: explicitReadOnly,
          allowActions,
          dangerous,
          defaultProfile: writeDir ? "default" : "read-only",
        });
        if (flags.booleans.has("--headless") || flags.values.get("--mode") === "headless") {
          if (hostOpt) {
            throw new Error("Cannot combine --host with --headless; headless runs locally.");
          }
          if (flags.booleans.has("--no-wait")) {
            throw new Error("Cannot combine --headless with --no-wait; --no-wait requires pane mode.");
          }
          const hRes = await runHeadlessPeer(registry, {
            harness: harnessName,
            cwd: flags.values.get("--cwd") ?? flags.values.get("-c") ?? process.cwd(),
            prompt,
            model: flags.values.get("--model"),
            effort: flags.values.get("--effort"),
            writeDir,
            account: flags.values.get("--account"),
            asIs: flags.booleans.has("--as-is"),
            permissionProfile,
            subagentPolicy: subagents,
            allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
            timeoutMs: waitMs,
            redact,
          });
          if (jsonOut) {
            console.log(JSON.stringify(hRes, null, 2));
          } else if (hRes.ok) {
            console.log(hRes.framedReply);
          } else {
            console.error(`Headless ${hRes.harness} failed${sessionHint(hRes.sessionId)}: ${hRes.error ?? "unknown error"}`);
          }
          process.exitCode = hRes.ok ? 0 : 1;
          return;
        }

        const keep = flags.booleans.has("--keep");
        const noWait = flags.booleans.has("--no-wait");
        const sp = await spawnPeerInRex(getRex(), registry, {
          harness: harnessName,
          cwd: flags.values.get("--cwd") ?? flags.values.get("-c"),
          model: flags.values.get("--model"),
          effort: flags.values.get("--effort"),
          writeDir,
          account: flags.values.get("--account"),
            asIs: flags.booleans.has("--as-is"),
          permissionProfile,
          subagentPolicy: subagents,
          ephemeral: !keep,
          focus: false,
          allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
          initialPrompt: prompt,
          waitReplyMs: waitMs,
          noWait,
          redact,
        });
        const outcome = sp.initialAskOutcome!;
        let kept = keep || outcome.status !== "completed";
        let cleanupWarning: string | undefined;
        if (!keep && outcome.status === "completed") {
          try {
            const closed = await closeLeasedPanes(getRex(), {
              blockIds: [sp.blockId],
              skipIfBusy: true,
              registry,
            });
            const isGone =
              closed.closedBlocks.includes(sp.blockId) ||
              closed.alreadyClosedBlocks.includes(sp.blockId);
            if (!isGone) {
              kept = true;
              cleanupWarning =
                closed.skipped.find((s) => s.blockId === sp.blockId)?.reason ??
                "Pane remained open after cleanup attempt.";
            }
          } catch (err: unknown) {
            kept = true;
            cleanupWarning = `Cleanup failed (pane retained): ${formatSanitizedError(err, redact)}`;
          }
        }
        if (jsonOut) {
          console.log(
            JSON.stringify(
              {
                spawnedBlockId: sp.blockId,
                effort: sp.effort,
                writeDir: sp.writeDir,
                kept,
                ...(cleanupWarning ? { cleanupWarning } : {}),
                ...outcome,
              },
              null,
              2,
            ),
          );
        } else if (outcome.framedReply) {
          console.log(outcome.framedReply);
          if (cleanupWarning) console.error(`Warning: pane ${sp.blockId} kept open (${cleanupWarning})`);
        } else {
          console.log(`Request ${outcome.requestId} on ${sp.blockId}: status=${outcome.status} ${outcome.error ?? ""}`);
        }
        if (outcome.status === "failed" || outcome.status === "blocked" || outcome.status === "timed_out") {
          process.exitCode = 1;
        }
        return;
      }

      if (dangerous) {
        throw new Error(
          "--dangerous only applies when launching new peers (`rex-agents spawn`, `rex-agents ask new:<harness>`, or `rex-agents fanout`). Already-running panes cannot change CLI permission flags retroactively.",
        );
      }

      const out = await askPeer(getRex(), registry, {
        target,
        prompt,
        cwdFilter: flags.values.get("--cwd") ?? flags.values.get("-c"),
        readOnly: allowActions ? false : explicitReadOnly ? true : undefined,
        subagents,
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        allowPrivilegedTarget: flags.booleans.has("--allow-privileged-target"),
        waitIdleMs: parseSecondsToMs(flags.values.get("--wait-idle"), 120_000),
        waitReplyMs: waitMs,
        noWait: flags.booleans.has("--no-wait"),
        parentRequestId: flags.values.get("--parent"),
        leaseId: flags.values.get("--lease-id"),
        maxDepth: flags.values.get("--max-depth") ? Number(flags.values.get("--max-depth")) : undefined,
        sessionId: flags.values.get("--session") ?? flags.values.get("-s") ?? "all",
        redact,
      });

      if (jsonOut) {
        console.log(JSON.stringify(out, null, 2));
      } else if (out.framedReply) {
        console.log(out.framedReply);
      } else {
        console.log(
          `Request ${out.requestId} (${out.targetHarness} @ ${out.targetBlockId}): status=${out.status}${out.error ? ` — ${out.error}` : ""}${out.resumeCommand ? `\nResume waiting: ${out.resumeCommand}` : ""}`,
        );
      }
      if (out.status === "failed" || out.status === "blocked" || out.status === "timed_out") {
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === "spawn") {
      const harnessName = flags.positionals[0];
      if (!harnessName) throw new Error("Usage: rex-agents spawn <harness> [options]");
      const promptOpt =
        flags.values.has("--prompt-file") || flags.positionals.length > 1
          ? readPromptArg(flags, 1)
          : undefined;

      const splitDir = flags.values.get("--split") as "right" | "left" | "above" | "below" | undefined;
      const spawnAlias = flags.values.get("--as") ?? flags.values.get("--alias");
      const rex = getRex();
      const who = rex.whoami();
      const isSameLocal = isRexClientSameAsLocal(rex, who);
      const anchor = isSameLocal ? process.env.REX_BLOCK?.trim() || who.block_id : undefined;

      const placement = splitDir
        ? (() => {
            if (!anchor) throw new Error("--split requires running inside an active local Rex pane ($REX_BLOCK)");
            return {
              kind: "split" as const,
              anchorBlockId: anchor,
              direction: splitDir,
              ratio: flags.values.get("--ratio") ? Number(flags.values.get("--ratio")) : undefined,
            };
          })()
        : {
            kind: "window" as const,
            name: flags.values.get("--window") || (spawnAlias ? `@${normalizeAliasName(spawnAlias)}` : `Peer: ${harnessName}`),
            sessionId: flags.values.get("--session") ?? flags.values.get("-s") ?? (isSameLocal ? who.session_id : undefined),
          };

      const permissionProfile = resolveLaunchPermissionProfile({
        readOnly: flags.booleans.has("--read-only"),
        allowActions: flags.booleans.has("--allow-actions"),
        dangerous: flags.booleans.has("--dangerous"),
        defaultProfile: "default",
      });

      const res = await spawnPeerInRex(rex, registry, {
        harness: harnessName,
        alias: spawnAlias,
        cwd: flags.values.get("--cwd") ?? flags.values.get("-c"),
        placement,
        model: flags.values.get("--model"),
        effort: flags.values.get("--effort"),
        writeDir,
        account: flags.values.get("--account"),
            asIs: flags.booleans.has("--as-is"),
        permissionProfile,
        subagentPolicy: parseSubagentPolicy(flags.values.get("--subagents")),
        ephemeral: flags.booleans.has("--ephemeral"),
        focus: flags.booleans.has("--focus"),
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        initialPrompt: promptOpt,
        waitReplyMs: parseSecondsToMs(flags.values.get("--wait"), 240_000),
      });

      // How to ask it again, unless this launch already failed to ask it.
      const askNext = askNextCommand(res, Boolean(res.server) && !isSameLocal);
      if (jsonOut) {
        console.log(JSON.stringify({ ...res, askNext }, null, 2));
      } else {
        const aliasInfo = res.alias ? `, alias=@${res.alias}` : "";
        const hostInfo = res.server ? `, host=${res.server}` : "";
        const dangerousInfo = res.dangerousModeApplied
          ? `, dangerousFlags="${res.dangerousFlagsUsed.join(" ")}"`
          : "";
        console.log(
          `Spawned ${res.harness} in ${res.blockId} (lease=${res.lease.leaseId}, profile=${res.permissionProfile}, readOnlyEnforced=${res.readOnlyEnforced}${aliasInfo}${hostInfo}${dangerousInfo})`,
        );
        if (res.initialAskOutcome?.framedReply) {
          console.log(res.initialAskOutcome.framedReply);
        }
        console.log(`Ask it next: ${askNext}`);
      }
      const initial = res.initialAskOutcome;
      if (initial && ["failed", "blocked", "timed_out"].includes(initial.status)) {
        if (!jsonOut) console.error(`Initial request ${initial.requestId} ${initial.status}. ${initial.error ?? ""}`);
        process.exitCode = 1;
      }
      return;
    }

    if (cmd === "fanout") {
      const harnessesRaw = flags.values.get("--harnesses") ?? flags.values.get("--harness");
      if (!harnessesRaw) {
        throw new Error("Usage: rex-agents fanout --harnesses claude,codex,agy <prompt>");
      }
      const harnesses = harnessesRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const prompt = readPromptArg(flags, 0);
      const mode =
        flags.booleans.has("--headless") || flags.values.get("--mode") === "headless"
          ? "headless"
          : "pane";
      if (mode === "headless" && hostOpt) {
        throw new Error("Cannot combine --host with --headless; headless runs locally.");
      }
      const permissionProfile = resolveLaunchPermissionProfile({
        readOnly: flags.booleans.has("--read-only"),
        allowActions: flags.booleans.has("--allow-actions"),
        dangerous: flags.booleans.has("--dangerous"),
        defaultProfile: writeDir ? "default" : "read-only",
      });

      const progress = new Set<string>();
      const res = await fanoutPeers(mode === "headless" ? (null as unknown as CliRexClient) : getRex(), registry, {
        harnesses,
        effort: flags.values.get("--effort"),
        writeDir,
        account: flags.values.get("--account"),
            asIs: flags.booleans.has("--as-is"),
        prompt,
        mode,
        cwd: flags.values.get("--cwd") ?? flags.values.get("-c"),
        permissionProfile,
        subagents: parseSubagentPolicy(flags.values.get("--subagents")),
        keepPanes: flags.booleans.has("--keep"),
        allowCrossRepo: flags.booleans.has("--allow-cross-repo"),
        timeoutMs: parseSecondsToMs(flags.values.get("--wait"), 240_000),
        redact: !flags.booleans.has("--raw-unredacted"),
        onProgress: (line) => {
          progress.add(line);
          process.stderr.write(`[rex-agents fanout] ${line}\n`);
        },
      });

      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (res.advisory && !progress.has(res.advisory)) {
          console.error(`Note: ${res.advisory}`);
        }
        for (const r of res.results) {
          console.log(
            `\n=== ${r.harness.toUpperCase()} (${r.status}, ${(r.durationMs / 1000).toFixed(1)}s, mode=${r.mode}) ===`,
          );
          if (r.ok) {
            console.log(r.framedReply);
          } else {
            console.log(`ERROR: ${r.error ?? "failed"}${sessionHint(r.sessionId)}`);
            if (r.closeCommand && !r.error?.includes(r.closeCommand)) console.log(`Its pane is still open. To close it, run ${r.closeCommand}.`);
          }
        }
      }
      if (res.results.every((r) => !r.ok)) process.exitCode = 1;
      return;
    }

    if (cmd === "close") {
      if (flags.positionals.length === 0 && !flags.booleans.has("--mine")) {
        throw new Error(
          "`close` requires one or more target block IDs / @aliases or `--mine` (e.g. `rex-agents close @reviewer` or `rex-agents close --mine`).",
        );
      }
      const res = await closeLeasedPanes(getRex(), {
        blockIds: flags.positionals.length > 0 ? flags.positionals : undefined,
        onlyMine: flags.booleans.has("--mine"),
        includeNeedsHuman: flags.booleans.has("--include-needs-human"),
      });
      if (jsonOut) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const c of res.closedBlocks) console.log(`closed ${c}`);
        for (const s of res.skipped) console.log(`skipped ${s.blockId}: ${s.reason}`);
        if (res.closedBlocks.length === 0 && res.skipped.length === 0) {
          console.log("No active leased panes matched.");
        }
      }
      return;
    }

    throw new Error(`Unknown subcommand "${cmd}". Run \`rex-agents --help\` for usage.`);
  } catch (err: unknown) {
    if (err instanceof RexSandboxError) {
      if (jsonOut) {
        console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
      } else {
        console.error(`[${err.code}] ${err.message}`);
      }
      process.exitCode = 2;
      return;
    }
    const whole = err instanceof Error ? err.message : String(err);
    const misspelt = misspeltHost(argv, whole);
    // Node repeats the whole command before what went wrong.
    const raw = whole.replace(/^Command failed:[^\n]*\n(?:Error: )?(?=\S)/, "");
    const msg = misspelt?.message ?? raw;
    const code = misspelt?.code ?? (err as { code?: string })?.code ?? "ERROR";
    if (jsonOut) {
      console.log(JSON.stringify({ ok: false, code, error: msg }, null, 2));
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exitCode = 1;
  }
}

void main();
