import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import { fanoutPeers } from "../src/core/fanout.js";
import { openPeerPaneInRex, runHeadlessPeer } from "../src/core/spawn.js";
import { CliRexClient } from "../src/rex/client.js";
import type { RexClient } from "../src/rex/client.js";
import {
  ACCOUNT_SHELL_FUNCTION,
  accountOverrides,
  leftBehind,
  recheckAccount,
  shellAccount,
  shellFolderPrefix,
  signedInIdentity,
  accountCommandPrefix,
  accountFolderEnv,
  accountShellLines,
  processFolderEnv,
  addAccount,
  adoptAccount,
  applyAccountLaunch,
  getAccountHome,
  getAccountsPath,
  listProfiles,
  readAccounts,
  removeAccount,
  resolveAccountLaunch,
  decideLaunch,
  stillThatPeer,
  noteTrouble,
  paneLaunch,
  shellLaunch,
  whichAccounts,
} from "../src/core/accounts.js";
import { createPreSpawnLease, getStateRoot, listActiveLeases, readAccountBinding, updateLease, writeAccountBinding } from "../src/rex/state.js";
import { SHARED, UNREADABLE, codexMachineSettings, projectSignInSettings, seedClaudeNote, shareFolder, signInSettings, signInSettingsFor, unreadableSettings } from "../src/core/sharing.js";
import { accountOptions, setTakesOver, shareAccount } from "../src/core/accounts.js";
import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { createMcpDispatcher, MCP_TOOLS } from "../src/mcp/server.js";

/** Every folder these tests make is taken away again when they are done, also the ones a test shut on purpose. */
const made: string[] = [];
function tempDir(prefix: string): string {
  // The real path: on macOS the folder for temporary files is itself reached through a link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of made) {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A home folder where a company account is signed in to Claude and Codex in the usual places. */
function home(): NodeJS.ProcessEnv {
  const dir = tempDir("rex-agents-accounts-");
  mkdirSync(join(dir, ".claude"));
  mkdirSync(join(dir, ".codex"));
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-company", emailAddress: "someone@example.com" } }));
  writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-company", access_token: "never-leaves" } }));
  return { HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local", "share") };
}

function signIn(env: NodeJS.ProcessEnv, harness: "claude" | "codex", account: string, identity: string): void {
  const folder = getAccountHome(harness, account, env);
  if (harness === "claude") writeFileSync(join(folder, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: identity } }));
  else writeFileSync(join(folder, "auth.json"), JSON.stringify({ tokens: { account_id: identity } }));
}

test("before anything is named, nothing is claimed about accounts", () => {
  const env = home();
  assert.deepEqual(whichAccounts(env).map((row) => [row.harness, row.account, row.state]), [
    ["claude", null, "unnamed"],
    ["codex", null, "unnamed"],
    ["pi", null, "unnamed"],
  ]);
  assert.deepEqual(listProfiles(env), []);
  assert.equal(existsSync(getAccountsPath(env)), false, "looking writes nothing");
});

test("naming the usual sign-ins records the provider's number and nothing else", () => {
  const env = home();
  const rows = addAccount("company", { usual: true }, env);
  assert.deepEqual(rows.map((row) => [row.harness, row.state, row.usual]), [
    ["claude", "ok", true],
    ["codex", "ok", true],
    ["pi", "unchecked", true],
  ]);
  const note = readAccounts(env);
  assert.deepEqual({ ...note.profiles.claude }, { company: { home: null, identity: "org-company" } });
  assert.deepEqual({ ...note.profiles.codex }, { company: { home: null, identity: "acct-company" } });
  const written = readFileSync(getAccountsPath(env), "utf8");
  assert.ok(!written.includes("@") && !written.includes("never-leaves"), "no address and no key in the note");
  assert.equal(statSync(getAccountsPath(env)).mode & 0o777, 0o600);
  assert.deepEqual(whichAccounts(env).map((row) => row.account), ["company", "company", "company"]);
});

test("a new account gets private folders and is refused until somebody signs in", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  const rows = addAccount("personal", { harnesses: ["claude", "codex"] }, env);
  assert.deepEqual(rows.map((row) => row.state), ["signed_out", "signed_out"]);
  assert.equal(statSync(getAccountHome("claude", "personal", env)).mode & 0o777, 0o700);
  assert.throws(() => resolveAccountLaunch("claude", "personal", env), /Nobody is signed in/);
  assert.throws(() => accountShellLines("personal", undefined, env), /Nobody is signed in/);

  signIn(env, "claude", "personal", "org-personal");
  assert.throws(() => resolveAccountLaunch("claude", "personal", env), /never recorded/, "a sign-in nobody confirmed is not used");
  adoptAccount("personal", ["claude"], env);
  const launch = resolveAccountLaunch("claude", "personal", env);
  assert.deepEqual([launch.variable, launch.home, launch.label], ["CLAUDE_CONFIG_DIR", getAccountHome("claude", "personal", env), "Personal"]);
  assert.deepEqual(accountShellLines("personal", ["claude"], env), [`export CLAUDE_CONFIG_DIR='${getAccountHome("claude", "personal", env)}'`]);
});

test("one sign-in can't have two names, and a folder with another sign-in is refused", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["claude", "codex"] }, env);
  // Somebody signed the company account in where the personal one belongs.
  signIn(env, "codex", "personal", "acct-company");
  assert.throws(() => adoptAccount("personal", ["codex"], env), /is the one named "company"/);
  assert.deepEqual(listProfiles(env).filter((row) => row.account === "personal" && row.harness === "codex").map((row) => [row.state, row.signedInAs]), [["other", "company"]]);
  assert.throws(() => resolveAccountLaunch("codex", "personal", env), /signed in as "company"/);

  // Signed in right, recorded, and later somebody signs in there with an account nobody named.
  signIn(env, "claude", "personal", "org-personal");
  adoptAccount("personal", ["claude"], env);
  signIn(env, "claude", "personal", "org-stranger");
  assert.throws(() => resolveAccountLaunch("claude", "personal", env), /an account without a name.*Nothing was started/);
  // Half a switch is worse than none: no lines at all when one harness is wrong.
  assert.throws(() => accountShellLines("personal", undefined, env));
});

test("a switch that is refused for one harness links nothing for another", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["claude", "codex"] }, env);
  signIn(env, "claude", "personal", "org-personal");
  adoptAccount("personal", ["claude"], env);
  // The usual Claude folder got key bindings since the account was added. A start, or a switch, links them in.
  writeFileSync(join(env.HOME!, ".claude", "keybindings.json"), "{}");
  const linked = join(getAccountHome("claude", "personal", env), "keybindings.json");
  // Claude is right and comes first. Codex is not signed in, so the switch is refused: nothing was linked.
  assert.throws(() => accountShellLines("personal", undefined, env), /This shell was not moved to "personal"\.\n {2}Nobody is signed in to codex/);
  assert.equal(existsSync(linked), false, "a refused switch changed a folder");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  assert.equal(accountShellLines("personal", undefined, env).length, 2);
  assert.equal(realpathSync(linked), realpathSync(join(env.HOME!, ".claude", "keybindings.json")));
});

test("a launch on the usual account clears a variable the caller had set", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  const launch = resolveAccountLaunch("codex", "company", env);
  assert.equal(launch.home, null);
  const started = applyAccountLaunch(launch, { ...env, CODEX_HOME: "/somewhere/else", KEEP: "1" });
  assert.deepEqual([started.CODEX_HOME, started.KEEP], [undefined, "1"]);
  assert.deepEqual(accountShellLines("company", ["codex"], env), ["unset CODEX_HOME"]);
  // And from a shell that moved the folder, `which` names the account that folder belongs to.
  addAccount("personal", { harnesses: ["codex"] }, env);
  const moved = whichAccounts({ ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }).find((row) => row.harness === "codex");
  assert.deepEqual([moved?.account, moved?.state], ["personal", "signed_out"]);
});

test("names and labels are checked, and forgetting a name deletes no sign-in", () => {
  const env = home();
  assert.throws(() => addAccount("Personal Account", {}, env), /lowercase/);
  assert.throws(() => addAccount("me", { label: "me@example.com" }, env), /never an address/);
  assert.throws(() => addAccount("me", { harnesses: ["agy"] }, env), /Antigravity has one sign-in/);
  addAccount("company", { usual: true }, env);
  assert.throws(() => addAccount("second", { usual: true }, env), /already named "company"/);
  assert.throws(() => resolveAccountLaunch("claude", "nobody", env), /No claude account named "nobody"\. There is: company/);
  addAccount("personal", { harnesses: ["claude"] }, env);
  signIn(env, "claude", "personal", "org-personal");
  const kept = removeAccount("personal", env);
  assert.deepEqual(kept, [getAccountHome("claude", "personal", env)]);
  assert.ok(existsSync(join(kept[0]!, ".claude.json")), "the sign-in is still there");
  assert.deepEqual(Object.keys(readAccounts(env).accounts), ["company"]);
});

test("a note this version doesn't understand is left alone", () => {
  const env = home();
  mkdirSync(join(env.XDG_CONFIG_HOME!, "rex-agents"), { recursive: true });
  writeFileSync(getAccountsPath(env), JSON.stringify({ version: 2, accounts: {} }));
  assert.throws(() => addAccount("company", { usual: true }, env), /not a version 1 accounts note/);
  assert.equal(readFileSync(getAccountsPath(env), "utf8"), JSON.stringify({ version: 2, accounts: {} }));
});

/** A stand-in for Codex that answers with the folder it was told to use. */
function echoingCodex(): AdapterRegistry {
  const adapter: HarnessAdapter = {
    id: "codex",
    displayName: "Codex stand-in",
    aliases: [],
    testedVersions: "0.0.0",
    capabilities: {
      interactiveTui: true,
      headlessExec: true,
      structuredTranscript: "none",
      osc7501Support: "none",
      sameCwdDisambiguation: "none",
      enforcesReadOnlyFlags: false,
      enforcesSubagentFlags: false,
      subagents: { supported: false, callerDelegationHint: "", calleeEncourageHint: "", calleeForbidHint: "" },
    },
    detectProcess: () => null,
    resolveBinary: () => ({ executable: process.execPath, prefixArgs: [], source: "path" }),
    resolveTranscript: () => ({ adapterId: "codex", status: "unavailable", confidence: "none", evidence: "none" }),
    readTranscript: () => ({ cursor: {}, turns: [], isIdle: true, hasPendingSubagents: false }),
    classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
    buildInteractiveLaunch: () => ({ command: [process.execPath, "-e", "process.exit(0)"], readOnlyEnforced: false, subagentPolicyEnforced: false }),
    buildHeadlessExec: (opts) => ({
      executable: process.execPath,
      args: ["-e", "console.log('home=' + (process.env.CODEX_HOME ?? 'usual') + (process.env.CODEX_API_KEY ? ' key' : ''))"],
      cwd: opts.cwd,
      readOnlyEnforced: false,
      subagentPolicyEnforced: false,
      parseOutput: (stdout, _stderr, exitCode) => ({ ok: exitCode === 0, replyMarkdown: stdout.trim() }),
    }),
  };
  return new AdapterRegistry([adapter]);
}

test("a peer asked to start on an account runs with that account's folder, and only after the sign-in is checked", async () => {
  const env = { ...process.env, ...home(), CODEX_HOME: "/the/callers/own" };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  const run = (account?: string) => runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", account, env });

  assert.equal((await run()).replyMarkdown, "home=/the/callers/own", "without --account nothing changes");
  assert.equal((await run("company")).replyMarkdown, "home=usual", "the usual account clears what the caller had set");
  await assert.rejects(run("personal"), /Nobody is signed in to codex for "personal"/);

  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  assert.equal((await run("personal")).replyMarkdown, `home=${getAccountHome("codex", "personal", env)}`);

  // Somebody signs the company account in there afterwards: nothing starts on the wrong plan.
  signIn(env, "codex", "personal", "acct-company");
  await assert.rejects(run("personal"), /signed in as "company".*Nothing was started/);
  await assert.rejects(run("nobody"), /No codex account named "nobody"/);
});

test("a pane gets the account's folder in its command, and its conversations are read from there", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["claude"] }, env);
  signIn(env, "claude", "personal", "org-personal");
  adoptAccount("personal", ["claude"], env);
  const folder = getAccountHome("claude", "personal", env);
  const personal = accountCommandPrefix(resolveAccountLaunch("claude", "personal", env));
  assert.equal(personal[0], "/usr/bin/env");
  assert.equal(personal.at(-1), `CLAUDE_CONFIG_DIR=${folder}`);
  // Whatever the Rex server's own environment carries that would be used instead of the sign-in is taken away.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"]) {
    assert.equal(personal[personal.indexOf(key) - 1], "-u", key);
  }
  // The usual folder: the variable is taken away, and every option stands before the first assignment, or `env`
  // would take the option for the program to run.
  const usual = accountCommandPrefix(resolveAccountLaunch("claude", "company", env));
  assert.equal(usual[usual.indexOf("CLAUDE_CONFIG_DIR") - 1], "-u");
  const firstAssignment = usual.findIndex((word) => word.includes("="));
  assert.ok(usual.slice(firstAssignment).every((word) => word.includes("=")), usual.join(" "));
  assert.equal(usual.at(-1), `HOME=${env.HOME}`);
  assert.equal(accountFolderEnv("claude", "personal", env).CLAUDE_CONFIG_DIR, folder);
  assert.equal(accountFolderEnv("claude", "company", { ...env, CLAUDE_CONFIG_DIR: "/else" }).CLAUDE_CONFIG_DIR, undefined);
  // No account on the lease, an account that was forgotten, or a harness without accounts: nothing changes.
  assert.equal(accountFolderEnv("claude", undefined, env), env);
  assert.equal(accountFolderEnv("claude", "forgotten", env), env);
  assert.equal(accountFolderEnv("agy", "personal", env), env);
});

test("a running harness says itself which folder it uses, where the system shows that", (t) => {
  const env = { ...home(), CLAUDE_CONFIG_DIR: "/the/callers/own" };
  if (!existsSync(`/proc/${process.pid}/environ`)) {
    assert.equal(processFolderEnv("claude", process.pid, env), env, "nothing is guessed where it can't be read");
    t.skip("this system doesn't show a process's environment");
    return;
  }
  // This test process was started without the variable, or with one: either way it is the process's own that counts.
  const own = readFileSync(`/proc/${process.pid}/environ`, "utf8").split("\0").find((entry) => entry.startsWith("CLAUDE_CONFIG_DIR="))?.slice("CLAUDE_CONFIG_DIR=".length);
  assert.equal(processFolderEnv("claude", process.pid, env).CLAUDE_CONFIG_DIR, own || undefined);
  assert.equal(processFolderEnv("claude", undefined, env), env);
  assert.equal(processFolderEnv("claude", 2 ** 30, env), env, "a process that is gone changes nothing");
  assert.equal(processFolderEnv("agy", process.pid, env), env);
});

test("a key in the shell never takes the place of the account that was named", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home(), CODEX_API_KEY: "invented-key-never-shown", ANTHROPIC_API_KEY: "invented-key-never-shown" };
  addAccount("company", { usual: true }, env);
  const run = (account?: string, from = env) => runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", account, env: from });

  // Asked for by name, and also when the shell is on a named account: the peer starts without the key.
  assert.equal((await run("company")).replyMarkdown, "home=usual");
  assert.equal((await run()).replyMarkdown, "home=usual", "the shell is on company, so the peer is too");
  // A shell on a folder nobody named is left alone, key and all.
  assert.equal((await run(undefined, { ...env, CODEX_HOME: "/the/callers/own" })).replyMarkdown, "home=/the/callers/own key");

  // The screen names the variable and never its value.
  const which = whichAccounts(env);
  assert.deepEqual(which.find((row) => row.harness === "codex")?.overriddenBy, ["CODEX_API_KEY"]);
  assert.deepEqual(which.find((row) => row.harness === "claude")?.overriddenBy, ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(accountOverrides("pi", env), []);
  assert.doesNotMatch(JSON.stringify(which), /invented-key/);
  // A switch takes the key out of the shell it is typed in.
  assert.deepEqual(accountShellLines("company", undefined, env), [
    "unset CLAUDE_CONFIG_DIR",
    "unset CODEX_HOME",
    "unset PI_CODING_AGENT_DIR",
    "unset ANTHROPIC_API_KEY",
    "unset CODEX_API_KEY",
  ]);
});

test("a shell that was moved to an account starts its peers there, with the same check", async () => {
  const env = { ...process.env, ...home() };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const folder = getAccountHome("codex", "personal", env);
  const moved = { ...env, CODEX_HOME: folder };
  const run = (from: NodeJS.ProcessEnv) => runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: from });

  assert.equal(shellAccount("codex", moved), "personal");
  assert.equal(shellAccount("codex", env), "company");
  assert.equal(shellAccount("codex", { ...env, CODEX_HOME: "/the/callers/own" }), undefined);
  assert.equal((await run(moved)).replyMarkdown, `home=${folder}`);
  // Somebody signs the company account in to the personal folder. The shell still says personal; nothing starts.
  signIn(env, "codex", "personal", "acct-company");
  await assert.rejects(run(moved), /signed in as "company".*Nothing was started/);

  // A pane inherits nothing from the caller, so the folder goes into its command.
  assert.deepEqual(shellFolderPrefix("codex", { ...env, CODEX_HOME: "/the/callers/own" }), ["/usr/bin/env", "CODEX_HOME=/the/callers/own"]);
  assert.deepEqual(shellFolderPrefix("codex", env), ["/usr/bin/env", "-u", "CODEX_HOME"], "the usual folder, whatever the Rex server was started with");
  // Somebody who never named an account and never moved the folder gets the command they always got.
  assert.deepEqual(shellFolderPrefix("codex", home()), []);
  assert.deepEqual(shellFolderPrefix("agy", env), []);
});

test("adding a name again never records a sign-in that changed", () => {
  const env = home();
  addAccount("company", { usual: true, label: "Work" }, env);
  addAccount("personal", {}, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const state = (account: string, harness: string) => listProfiles(env).find((row) => row.account === account && row.harness === harness)?.state;

  // Somebody else signs in to both folders. Running add again is the easy thing to try.
  writeFileSync(join(env.HOME!, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-stranger" } }));
  signIn(env, "codex", "personal", "acct-stranger-2");
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  assert.equal(state("company", "codex"), "other");
  assert.equal(state("personal", "codex"), "other");
  // The label it has stays, unless another is given.
  assert.equal(readAccounts(env).accounts.company?.label, "Work");
  addAccount("company", { usual: true, label: "Office" }, env);
  assert.equal(readAccounts(env).accounts.company?.label, "Office");
  assert.equal(state("company", "codex"), "other");

  // A name that was forgotten and comes back doesn't trust what is in its old folder either.
  removeAccount("personal", env);
  addAccount("personal", {}, env);
  assert.equal(state("personal", "codex"), "unrecorded");
  assert.throws(() => resolveAccountLaunch("codex", "personal", env), /never recorded/);
});

test("only a provider's number is recorded and shown, whatever the files hold", () => {
  const env = home();
  // A sign-in file with an address where the number belongs.
  writeFileSync(join(env.HOME!, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "someone@example.com" } }));
  assert.equal(signedInIdentity("codex", join(env.HOME!, ".codex"), true), null);
  // Somebody is signed in there and it can't be told who. That is said, and nothing is named or written.
  assert.throws(() => addAccount("company", { usual: true }, env), /Can't tell who is signed in to codex in its usual folder/);
  assert.equal(existsSync(getAccountsPath(env)), false);

  // A note written by hand, with an address as a label, an address as a number and a name no command would take.
  mkdirSync(join(env.XDG_CONFIG_HOME!, "rex-agents"), { recursive: true });
  writeFileSync(
    getAccountsPath(env),
    JSON.stringify({
      version: 1,
      accounts: { company: { label: "someone@example.com" }, "Bad Name": { label: "x" }, personal: { label: "Home" } },
      profiles: { codex: { company: { home: null, identity: "someone@example.com" }, personal: { home: 7, identity: "acct-9" } }, other: { company: { home: null } } },
    }),
  );
  const note = readAccounts(env);
  assert.deepEqual(JSON.parse(JSON.stringify(note.accounts)), { company: { label: "Company" }, personal: { label: "Home" } });
  // A folder that is not a whole path is a mistake. It never becomes the usual folder, which is another account.
  assert.deepEqual(JSON.parse(JSON.stringify(note.profiles)), { codex: { company: { home: null, identity: null } } });
  assert.throws(() => resolveAccountLaunch("codex", "personal", env), /No codex account named "personal"/);
  assert.doesNotMatch(JSON.stringify([listProfiles(env), whichAccounts(env)]), /example\.com/);

  // What was not understood is somebody else's, or a mistake to be mended by hand. A change keeps all of it.
  addAccount("client", { harnesses: ["codex"] }, env);
  const kept = JSON.parse(readFileSync(getAccountsPath(env), "utf8"));
  assert.deepEqual(kept.accounts["Bad Name"], { label: "x" });
  assert.deepEqual(kept.accounts.company, { label: "someone@example.com" }, "a label nobody changed stays as it was written");
  assert.deepEqual(kept.profiles.other, { company: { home: null } });
  assert.deepEqual(kept.profiles.codex.personal, { home: 7, identity: "acct-9" });
  // A record that is not a provider's number is not used, not shown, and not thrown away: it stays in the
  // file as it was written, and that folder says "can't tell who" until somebody adopts again.
  assert.equal(kept.profiles.codex.company.identity, "someone@example.com");
  assert.equal(listProfiles(env).find((row) => row.account === "company" && row.harness === "codex")?.state, "unknown");
  assert.throws(() => resolveAccountLaunch("codex", "company", env), /Can't tell who is signed in to codex for "company"/);
  assert.equal(kept.profiles.codex.client.home, getAccountHome("codex", "client", env));
  // Forgetting a name takes away what was understood of it, and still nothing else.
  removeAccount("client", env);
  const after = JSON.parse(readFileSync(getAccountsPath(env), "utf8"));
  assert.equal(after.accounts.client, undefined);
  assert.equal(after.profiles.codex.client, undefined);
  assert.deepEqual(after.profiles.codex.personal, { home: 7, identity: "acct-9" });

  // Nothing with the shape of a key is taken for a provider's number, in a sign-in file or in the note.
  writeFileSync(join(env.HOME!, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "sk-" + "abcdefghijklmnopqrstuvwx" } }));
  assert.equal(signedInIdentity("codex", join(env.HOME!, ".codex"), true), null);
  for (const label of ["\u3164", "a\u2800b", "x\u034fy", "a\u2028b", "sk-" + "abcdefghijklmnopqrstuv"]) {
    assert.throws(() => addAccount("odd", { label }, env), /A label is 1 to 24 characters/, JSON.stringify(label));
  }
});

test("a link in place of an account's folder or sign-in is refused", () => {
  const env = home();
  const elsewhere = tempDir("rex-agents-elsewhere-");
  const folder = getAccountHome("codex", "client", env);
  mkdirSync(join(folder, ".."), { recursive: true });
  symlinkSync(elsewhere, folder);
  chmodSync(elsewhere, 0o755);
  const modeBefore = statSync(elsewhere).mode & 0o777;
  assert.throws(() => addAccount("client", { harnesses: ["codex"] }, env), /is a link, not a folder\. Nothing was changed/);
  assert.equal(statSync(elsewhere).mode & 0o777, modeBefore, "the folder it points at is not touched");

  // A folder that was already there keeps its permissions, and its sign-in is not taken on trust.
  const kept = getAccountHome("codex", "kept", env);
  mkdirSync(kept, { recursive: true, mode: 0o755 });
  const before = statSync(kept).mode & 0o777;
  addAccount("kept", { harnesses: ["codex"] }, env);
  assert.equal(statSync(kept).mode & 0o777, before);

  // The sign-in file itself as a link to another account's.
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  writeFileSync(join(elsewhere, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-personal" } }));
  const file = join(getAccountHome("codex", "personal", env), "auth.json");
  spawnSync("rm", [file]);
  symlinkSync(join(elsewhere, "auth.json"), file);
  assert.throws(() => resolveAccountLaunch("codex", "personal", env), /Can't tell who is signed in to codex for "personal".*Nothing was started/);
  assert.equal(listProfiles(env).find((row) => row.account === "personal")?.state, "unknown");
  // Not being able to tell is not "nobody is signed in": a launch from a shell on that account is refused too.
  assert.throws(() => shellLaunch("codex", { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }), /Can't tell who is signed in/);
  // So is a sign-in file that can't be understood, or a number that doesn't look like one.
  spawnSync("rm", [file]);
  writeFileSync(file, "{half a file");
  assert.throws(() => shellLaunch("codex", { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }), /Can't tell who is signed in/);
  writeFileSync(file, JSON.stringify({ tokens: { account_id: "glpat-" + "abcdefghij0123456789" } }));
  assert.throws(() => shellLaunch("codex", { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }), /Can't tell who is signed in/);
  // A recorded account whose folder now holds a key and no account: whose key it is can't be told either.
  writeFileSync(file, JSON.stringify({ OPENAI_API_KEY: "invented", tokens: null }));
  assert.throws(() => shellLaunch("codex", { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }), /Can't tell who is signed in/);
  // A key in the file is what Codex uses, whatever tokens were left beside it.
  writeFileSync(file, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "invented", tokens: { account_id: "acct-personal" } }));
  assert.equal(listProfiles(env).find((row) => row.account === "personal")?.state, "unknown");
  // A folder that signs in with a key has no number to record, so it can never be proven. It starts only when
  // somebody says: as it is.
  addAccount("spare", { harnesses: ["codex"] }, env);
  writeFileSync(join(getAccountHome("codex", "spare", env), "auth.json"), JSON.stringify({ OPENAI_API_KEY: "invented", tokens: null }));
  const spare = { ...env, CODEX_HOME: getAccountHome("codex", "spare", env) };
  assert.throws(() => shellLaunch("codex", spare), /Nobody is signed in to codex for "spare"[\s\S]*add --as-is/);
  const asIs = decideLaunch("codex", { how: "pane", asIs: true }, spare);
  assert.deepEqual(asIs.kind === "as_is" ? [asIs.launch.account, asIs.launch.checked, asIs.launch.identity, asIs.launch.asIs] : asIs, ["spare", false, null, true]);
});

test("a prompt is held back when the sign-in changed after the peer started", () => {
  const env = home();
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  // What a peer keeps from its start: the name, the folder and the number that was checked.
  const launch = resolveAccountLaunch("codex", "personal", env);
  assert.equal(launch.identity, "acct-personal");
  assert.equal(launch.folder, getAccountHome("codex", "personal", env));
  const started = { account: launch.account, folder: launch.folder, usual: launch.home === null, identity: launch.identity, unchecked: false };
  recheckAccount("codex", started, env);
  recheckAccount("codex", undefined, env);
  recheckAccount("codex", null, env);
  recheckAccount("agy", started, env);

  // The name is forgotten and given to the usual folder, where the right account is signed in. The peer still
  // runs in the first folder, and that is the one that counts.
  removeAccount("personal", env);
  writeFileSync(join(env.HOME!, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-personal-2" } }));
  addAccount("personal", { usual: true, harnesses: ["codex"] }, env);
  recheckAccount("codex", started, env);
  signIn(env, "codex", "personal", "acct-somebody");
  assert.throws(() => recheckAccount("codex", started, env), /signed in as somebody else than when this peer started\. Nothing was sent/);
  spawnSync("rm", [join(launch.home!, "auth.json")]);
  assert.throws(() => recheckAccount("codex", started, env), /no longer signed in\. Nothing was sent/);
  // A peer on the usual folder is held to that folder by its path, whoever asks and from whatever home.
  const usual = { account: "company", folder: join(env.HOME!, ".codex"), usual: true, identity: "acct-personal-2", unchecked: false };
  recheckAccount("codex", usual, { ...env, HOME: "/another/home" });
  assert.throws(() => recheckAccount("codex", { ...usual, identity: "acct-other" }, env), /Nothing was sent/);
  // A peer that was started as it is, or on a harness that can't be checked, has nothing to compare with.
  recheckAccount("codex", { ...usual, identity: null, unchecked: true }, env);
});

test("a fanout starts nobody when one harness has the wrong sign-in", async () => {
  const env = { ...process.env, ...home() };
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  signIn(env, "codex", "personal", "acct-somebody");
  let started = 0;
  const base = echoingCodex().get("codex")!;
  const counting = (id: string): HarnessAdapter => ({
    ...base,
    id,
    buildHeadlessExec: (opts) => {
      started += 1;
      return base.buildHeadlessExec!(opts);
    },
  });
  const registry = new AdapterRegistry([counting("claude"), counting("codex")]);
  const fan = () =>
    fanoutPeers(null as unknown as RexClient, registry, { harnesses: ["claude", "codex"], prompt: "ping", cwd: process.cwd(), mode: "headless", account: "personal", env });
  await assert.rejects(fan(), /codex for "personal" is signed in as an account without a name/);
  assert.equal(started, 0, "Claude was fine, and still must not start alone");
});

test("the switch function runs only lines that switch, and survives any folder name", () => {
  const dir = tempDir("rex-agents-acct-");
  const odd = join(dir, "it's $HOME `x` \"q\"");
  mkdirSync(odd, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...home(), XDG_DATA_HOME: odd };
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  // A stand-in for the installed command: the built CLI, in this invented home.
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "rex-agents"), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  const sh = (script: string) =>
    spawnSync("bash", ["-c", `${ACCOUNT_SHELL_FUNCTION}\n${script}`], {
      encoding: "utf8",
      cwd: dir,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: odd },
    });

  const used = sh('acct use personal >/dev/null && printf "%s" "$CODEX_HOME"');
  assert.equal(used.status, 0, used.stderr);
  assert.equal(used.stdout, getAccountHome("codex", "personal", env));
  // Help is words, not a switch. Nothing of it is run, and the shell stays where it was. The help's first line
  // ends in "rm NAME]", which a shell would run as a command: a file of that name must still be there.
  writeFileSync(join(dir, "NAME]"), "");
  for (const flag of ["--help", "-h", ""]) {
    const helped = sh(`cd "${dir}" && acct use ${flag} >/dev/null 2>&1; printf "%s|%s" "\${CODEX_HOME:-unset}" "$(ls | tr "\n" " ")"`);
    assert.equal(helped.stdout, "unset|NAME] bin it's $HOME `x` \"q\" ", flag);
  }
  const unknown = sh('acct use nobody 2>/dev/null; printf "%s|%s" "$?" "${CODEX_HOME:-unset}"');
  assert.equal(unknown.stdout, "1|unset");
});

test("a switch says which harness it leaves on another account", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("client", { harnesses: ["claude"] }, env);
  assert.deepEqual(leftBehind("client", env), [
    { harness: "codex", account: "company" },
    { harness: "pi", account: "company" },
  ]);
  assert.deepEqual(leftBehind("company", env), []);
  assert.equal(resolveAccountLaunch("pi", "company", env).checked, false);
});

test("the screens say what is wrong and what to do about it", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  signIn(env, "codex", "personal", "acct-stranger");
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...extra } });

  const list = run(["account", "list"]);
  assert.equal(list.status, 1);
  assert.match(list.stdout, /ANOTHER SIGN-IN \(not one of your names\)/);
  assert.match(list.stdout, /Somebody other than the recorded sign-in is signed in to codex for "personal"\. Nothing starts there until that is settled:/);
  assert.match(list.stdout, /rex-agents account adopt personal codex/);
  assert.match(list.stdout, /can't be checked: pi doesn't say who is signed in, so only its folder is known/);

  const which = run(["account"], { ANTHROPIC_API_KEY: "invented-key-never-shown" });
  assert.equal(which.status, 0);
  assert.match(which.stdout, /ANTHROPIC_API_KEY is set in this shell\. claude started by hand here uses that instead of the account shown/);
  assert.doesNotMatch(which.stdout + which.stderr, /invented-key/);

  // A switch says on the side what it takes out of the shell, and prints only lines a shell can run.
  const moved = run(["account", "env", "company"], { CODEX_API_KEY: "invented-key-never-shown" });
  assert.equal(moved.status, 0);
  assert.match(moved.stderr, /CODEX_API_KEY would be used instead of the account, so it is taken out of this shell/);
  assert.ok(moved.stdout.trim().split("\n").every((line) => /^(unset [A-Z_]+|export [A-Z_]+='.*')$/.test(line)), moved.stdout);
  assert.doesNotMatch(moved.stdout + moved.stderr, /invented-key/);

  const help = run(["help", "account"]);
  assert.match(help.stdout, /list: every named account/);
  assert.match(help.stdout, /eval "\$\(rex-agents account shell\)"/);
});

test("two commands at once both keep what they changed", async () => {
  const env = home();
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const names = ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"];
  const codes = await Promise.all(
    names.map(
      (name) =>
        new Promise<number | null>((done) => {
          const child = spawn(process.execPath, [cli, "account", "add", name, "--harness", "codex"], { env: { PATH: process.env.PATH, ...env }, stdio: "ignore" });
          child.on("exit", done);
        }),
    ),
  );
  assert.deepEqual(codes, names.map(() => 0));
  assert.deepEqual(Object.keys(readAccounts(env).accounts).sort(), names);
  assert.equal(existsSync(`${getAccountsPath(env)}.lock`), false, "the lock is given back");
});

test("a note that is a link is written where it points, and the link stays", () => {
  const env = home();
  const kept = tempDir("rex-agents-settings-");
  const real = join(kept, "accounts.json");
  writeFileSync(real, JSON.stringify({ version: 1, accounts: {}, profiles: {} }));
  mkdirSync(join(env.XDG_CONFIG_HOME!, "rex-agents"), { recursive: true });
  symlinkSync(real, getAccountsPath(env));
  addAccount("company", { usual: true }, env);
  assert.equal(lstatSync(getAccountsPath(env)).isSymbolicLink(), true);
  assert.match(readFileSync(real, "utf8"), /"company"/);
});

test("a name every object has is a name like any other, and odd labels are refused", () => {
  const env = home();
  assert.throws(() => removeAccount("constructor", env), /No account named "constructor"/);
  assert.throws(() => resolveAccountLaunch("codex", "constructor", env), /No codex account named "constructor"/);
  assert.throws(() => addAccount("personal", { harnesses: ["constructor"] }, env), /No accounts for "constructor"/);
  addAccount("constructor", { harnesses: ["codex"] }, env);
  assert.deepEqual(listProfiles(env).map((row) => [row.account, row.harness]), [["constructor", "codex"]]);
  removeAccount("constructor", env);
  assert.deepEqual(listProfiles(env), []);
  // Not seen, turning text around, or an address written with another sign for "at".
  for (const label of ["me\u202egro", "a\u009bb", "me\uff20example.com", "zero\u200bwidth", "tab\there"]) {
    assert.throws(() => addAccount("personal", { label }, env), /A label is 1 to 24 characters/, JSON.stringify(label));
  }
  addAccount("personal", { label: "Zuhause ö" }, env);
  assert.equal(readAccounts(env).accounts.personal?.label, "Zuhause ö");
});

test("which reads the file the harness would read, and says when a shell is on folders without a name", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["claude", "codex"] }, env);
  // The variable names the usual folder. Claude then reads the file inside it, not the one beside it: that is
  // another place than the usual account, on screen and for a launch alike.
  writeFileSync(join(env.HOME!, ".claude", ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
  const named = { ...env, CLAUDE_CONFIG_DIR: join(env.HOME!, ".claude") };
  const told = whichAccounts(named).find((row) => row.harness === "claude");
  assert.deepEqual([told?.account, told?.state], [null, "unnamed"]);
  assert.equal(shellAccount("claude", named), undefined);
  assert.deepEqual(shellFolderPrefix("claude", named), ["/usr/bin/env", `CLAUDE_CONFIG_DIR=${join(env.HOME!, ".claude")}`], "the pane gets the variable as the shell has it");
  // And the usual account itself is now in doubt: its folder has one credential and two files that name two
  // accounts for it.
  assert.equal(whichAccounts(env).find((row) => row.harness === "claude")?.state, "unknown");
  // Codex keeps its sign-in inside its folder either way, so there the variable changes nothing.
  assert.equal(shellAccount("codex", { ...env, CODEX_HOME: join(env.HOME!, ".codex") }), "company");

  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...extra } });
  const elsewhere = run(["account"], { CLAUDE_CONFIG_DIR: "/somewhere/else", CODEX_HOME: "/somewhere/else", PI_CODING_AGENT_DIR: "/somewhere/else" });
  assert.match(elsewhere.stdout, /This shell is on folders without a name\. Named: company, personal\./);
  assert.doesNotMatch(elsewhere.stdout, /No accounts are named yet/);

  // An option a command doesn't take is refused, not ignored.
  const rm = run(["account", "rm", "personal", "--harness", "codex"]);
  assert.equal(rm.status, 1);
  assert.match(rm.stderr, /account rm doesn't take --harness\. Nothing was changed/);
  assert.ok(readAccounts(env).accounts.personal);
  assert.match(run(["account", "adopt", "personal", "--label", "X"]).stderr, /account adopt doesn't take --label/);
  assert.match(run(["account", "add", "personal", "--usual"]).stderr, /already has a claude folder of its own/);
  const codexOnly = run(["account", "list", "--harness", "codex"]).stdout;
  // By the rows, not by any word: a folder's path may hold a harness's name.
  assert.ok(/^codex\b/m.test(codexOnly) && !/^claude\b/m.test(codexOnly), codexOnly);

  // Recording nothing is not a success.
  const adopt = run(["account", "adopt", "personal"]);
  assert.equal(adopt.status, 1);
  assert.match(adopt.stderr, /nobody is signed in for "personal", so nothing was recorded/);

  // A note that can't be read is said to be that, not to be damaged.
  if (process.getuid?.() !== 0) {
    chmodSync(getAccountsPath(env), 0o000);
    const unreadable = run(["account"]);
    chmodSync(getAccountsPath(env), 0o600);
    assert.match(unreadable.stderr, /can't be read\. Check who may read it and where it points; nothing was changed/);
  }
});

test("the lock is never taken from a program that still runs, and never waits for ever", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  const lock = `${getAccountsPath(env)}.lock`;
  // Left behind by a command that was stopped: its program is gone.
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `${2 ** 30}:abandoned`);
  addAccount("first", { harnesses: ["codex"] }, env);
  assert.ok(readAccounts(env).accounts.first);
  assert.equal(existsSync(lock), false);

  // Held by a program that still runs, however long ago it took it: nothing is taken, and the wait ends with words.
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `${process.pid}:somebody-else`);
  const began = Date.now();
  assert.throws(() => addAccount("second", { harnesses: ["codex"] }, env), /still changing the names\. Nothing was changed\. Try again/);
  assert.ok(Date.now() - began < 9000, "it gave up in time");
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), `${process.pid}:somebody-else`, "the other program's lock is still its own");
  assert.equal(readAccounts(env).accounts.second, undefined);
  spawnSync("rm", ["-r", lock]);

  // A folder that can't be written is said at once, not waited for.
  if (process.getuid?.() !== 0) {
    const dir = join(env.XDG_CONFIG_HOME!, "rex-agents");
    chmodSync(dir, 0o500);
    const start = Date.now();
    assert.throws(() => addAccount("third", { harnesses: ["codex"] }, env), /can't be changed here \(EACCES\)/);
    chmodSync(dir, 0o700);
    assert.ok(Date.now() - start < 1000);
  }
});

test("a note that is there and can't be understood stops a launch instead of switching the check off", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  addAccount("company", { usual: true }, env);
  writeFileSync(getAccountsPath(env), '{"version": 1, "accounts": {"company": {"label": "Company"},}}');
  assert.throws(() => shellAccount("codex", env), /is not valid JSON/);
  assert.throws(() => shellFolderPrefix("codex", env), /is not valid JSON/);
  await assert.rejects(runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env }), /is not valid JSON/);
  // Somebody who has no note at all is asked nothing.
  const none: NodeJS.ProcessEnv = { ...process.env, ...home() };
  assert.equal((await runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: none })).replyMarkdown, "home=usual");
});

test("naming the usual sign-ins never holds a harness to a sign-in that isn't there", async () => {
  // Signed in to Codex only. Claude is used with a key here.
  const env: NodeJS.ProcessEnv = { ...process.env, ...home(), CODEX_API_KEY: "invented-key-never-shown" };
  spawnSync("rm", [join(env.HOME!, ".claude.json")]);
  const rows = addAccount("company", { usual: true }, env);
  assert.deepEqual(rows.map((row) => row.harness), ["codex", "pi"], "Claude has nobody signed in, so it gets no name");
  assert.equal(shellAccount("claude", env), undefined);
  // Asked for by name it is named, and says that nobody is signed in.
  const asked = addAccount("company", { usual: true, harnesses: ["claude"] }, env);
  assert.deepEqual(asked.find((row) => row.harness === "claude")?.state, "signed_out");
  // A launch from that shell is then not refused: nobody named this account for it. The key stays as it was.
  const claudeLike = echoingCodex();
  assert.equal((await runHeadlessPeer(claudeLike, { harness: "codex", cwd: process.cwd(), prompt: "ping", env })).replyMarkdown, "home=usual", "codex is on company, so its key is left out");
  spawnSync("rm", [join(env.HOME!, ".codex", "auth.json")]);
  assert.equal((await runHeadlessPeer(claudeLike, { harness: "codex", cwd: process.cwd(), prompt: "ping", env })).replyMarkdown, "home=usual key", "nobody is signed in: the launch goes on as it always did");
  await assert.rejects(runHeadlessPeer(claudeLike, { harness: "codex", cwd: process.cwd(), prompt: "ping", account: "company", env }), /Nobody is signed in to codex for "company"/);
  // The command says which harness it left without a name, and how to name it anyway.
  const said = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), "account", "add", "work", "--usual"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...(() => { const h = home(); spawnSync("rm", [join(h.HOME!, ".claude.json")]); return h; })() },
  });
  assert.match(said.stderr, /nobody is signed in to claude in its usual folder, so it got no name\. To name it anyway: rex-agents account add work --usual --harness claude/);
  // With nobody signed in anywhere there is nothing to name.
  const empty = home();
  spawnSync("rm", [join(empty.HOME!, ".claude.json"), join(empty.HOME!, ".codex", "auth.json")]);
  assert.throws(() => addAccount("company", { usual: true }, empty), /there is nothing to name/);
});

test("a fanout from a shell on a named account checks everybody first, without --account", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  signIn(env, "codex", "personal", "acct-somebody");
  const moved = { ...env, CLAUDE_CONFIG_DIR: getAccountHome("claude", "personal", env), CODEX_HOME: getAccountHome("codex", "personal", env) };
  let started = 0;
  const base = echoingCodex().get("codex")!;
  const counting = (id: string): HarnessAdapter => ({ ...base, id, buildHeadlessExec: (opts) => ((started += 1), base.buildHeadlessExec!(opts)) });
  const registry = new AdapterRegistry([counting("claude"), counting("codex")]);
  await assert.rejects(
    fanoutPeers(null as unknown as RexClient, registry, { harnesses: ["claude", "codex"], prompt: "ping", cwd: process.cwd(), mode: "headless", env: moved }),
    /codex for "personal" is signed in as an account without a name/,
  );
  assert.equal(started, 0);
});

/** Opens a pane with a stand-in Rex that only notes the command it was asked to run, and stops there. */
async function paneCommand(env: NodeJS.ProcessEnv, account?: string, server?: string): Promise<string[]> {
  const rex = new CliRexClient({ binaryPath: process.execPath });
  let command: string[] = [];
  const who = { host_id: "host-1", instance_id: "instance-1", block_id: "block:caller", session_id: "session-1" };
  Object.assign(rex, {
    server,
    whoami: () => who,
    forServer: () => Object.assign(new CliRexClient({ binaryPath: process.execPath }), { whoami: () => who }),
    listSessions: () => [{ session_id: "session-1" }],
    openWindow: (opts: { command: string[] }) => {
      command = opts.command;
      throw new Error("far enough");
    },
  });
  const state: NodeJS.ProcessEnv = { ...env, XDG_STATE_HOME: join(env.HOME!, ".local", "state"), REX_BLOCK: "block:caller", REX_SESSION: "session-1" };
  await assert.rejects(openPeerPaneInRex(rex, echoingCodex(), { harness: "codex", cwd: process.cwd(), account, env: state }), /far enough/);
  return command;
}

test("the command a pane is opened with carries the account, and a wrong sign-in opens no pane", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  delete env.CODEX_HOME;
  // Nobody named anything and nothing is set: the command is the harness's own, as it always was.
  assert.deepEqual((await paneCommand(env)).slice(0, 1), [process.execPath]);

  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const folder = getAccountHome("codex", "personal", env);

  // Named, and from a shell that was moved there: the same words either way.
  const named = await paneCommand(env, "personal");
  assert.equal(named[0], "/usr/bin/env");
  assert.ok(named.includes(`CODEX_HOME=${folder}`), named.join(" "));
  assert.equal(named[named.indexOf("CODEX_API_KEY") - 1], "-u");
  assert.deepEqual(await paneCommand({ ...env, CODEX_HOME: folder }), named);
  // A shell on the usual account says so in the command, whatever the Rex server was started with.
  const usual = await paneCommand(env);
  assert.deepEqual(usual.slice(usual.indexOf("CODEX_HOME") - 1, usual.indexOf("CODEX_HOME") + 1), ["-u", "CODEX_HOME"]);
  // This machine reached by its own host label is still this machine.
  assert.deepEqual(await paneCommand({ ...env, CODEX_HOME: folder }, undefined, "this-machine"), named);

  // Somebody else signs in to the personal folder. No pane opens, named or from the moved shell.
  signIn(env, "codex", "personal", "acct-somebody");
  const rex = new CliRexClient({ binaryPath: process.execPath });
  let opened = false;
  Object.assign(rex, {
    whoami: () => ({ host_id: "host-1", instance_id: "instance-1", block_id: "block:caller", session_id: "session-1" }),
    listSessions: () => [{ session_id: "session-1" }],
    openWindow: () => ((opened = true), { block_id: "block:new" }),
  });
  for (const opts of [{ account: "personal", env }, { env: { ...env, CODEX_HOME: folder } }]) {
    await assert.rejects(openPeerPaneInRex(rex, echoingCodex(), { harness: "codex", cwd: process.cwd(), ...opts }), /not as the one recorded\. Nothing was started/);
  }
  assert.equal(opened, false);
});

test("a note that is there and can't be reached is not the same as no note", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  // The note is a link into a folder of settings that is not there right now.
  const kept = tempDir("rex-agents-away-");
  const note = getAccountsPath(env);
  spawnSync("mv", [note, join(kept, "accounts.json")]);
  symlinkSync(join(kept, "accounts.json"), note);
  assert.equal(shellAccount("codex", env), "company");
  spawnSync("mv", [join(kept, "accounts.json"), join(kept, "elsewhere.json")]);
  assert.throws(() => shellAccount("codex", env), /can't be read\. Check who may read it and where it points/);
  assert.throws(() => whichAccounts(env), /can't be read/);
  // A config folder that may not be entered.
  if (process.getuid?.() !== 0) {
    const other = home();
    addAccount("company", { usual: true }, other);
    chmodSync(join(other.XDG_CONFIG_HOME!, "rex-agents"), 0o000);
    try {
      assert.throws(() => shellAccount("codex", other), /can't be read/);
    } finally {
      chmodSync(join(other.XDG_CONFIG_HOME!, "rex-agents"), 0o700);
    }
  }
});

test("a folder nobody recorded holds a launch to nothing, whoever is signed in there", async () => {
  // personal was made and never adopted. The company sign-in is in its folder, and the shell carries a key.
  const env: NodeJS.ProcessEnv = { ...process.env, ...home(), CODEX_API_KEY: "invented-key-never-shown" };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-company");
  const folder = getAccountHome("codex", "personal", env);
  assert.equal(shellLaunch("codex", { ...env, CODEX_HOME: folder }), undefined);
  assert.equal((await runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: { ...env, CODEX_HOME: folder } })).replyMarkdown, `home=${folder} key`);
  // Asked for by name, it is still refused: the name was given and nothing backs it.
  await assert.rejects(runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", account: "personal", env }), /signed in as "company"/);
});

test("a name spelled like something every object has survives in the note", () => {
  const env = home();
  mkdirSync(join(env.XDG_CONFIG_HOME!, "rex-agents"), { recursive: true });
  writeFileSync(
    getAccountsPath(env),
    '{"version": 1, "accounts": {"__proto__": {"label": "x"}, "company": {"label": "Company"}}, "profiles": {"__proto__": {"a": {"home": null}}, "codex": {"__proto__": {"home": "/x"}, "company": {"home": null, "identity": "acct-1"}}}}',
  );
  addAccount("personal", { harnesses: ["codex"] }, env);
  removeAccount("personal", env);
  const text = readFileSync(getAccountsPath(env), "utf8");
  assert.equal((text.match(/"__proto__"/g) ?? []).length, 3, text);
  assert.match(text, /"acct-1"/);
});

test("what a peer was started with outlives its lease, and two waiters can't both take an abandoned lock", async () => {
  const env: NodeJS.ProcessEnv = { ...home() };
  env.XDG_STATE_HOME = join(env.HOME!, ".local", "state");
  // What a pane's peer was started with is a record of its own. The lease runs out and is released; it stays.
  const lease = await createPreSpawnLease({ hostId: "host-1", serverInstanceId: "instance-1", sessionId: "session-1", harness: "codex", cwd: process.cwd(), account: "personal", ephemeral: false, ttlMs: 1 }, env);
  await updateLease(lease.leaseId, { blockId: "block:peer", status: "active", spawnedPid: 4242 }, env);
  writeAccountBinding({ blockId: "block:peer", harness: "codex", account: "personal", folder: "/folders/personal", usual: false, identity: "acct-personal", unchecked: false, pid: 4242 }, env);
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(listActiveLeases({ blockId: "block:peer" }, env), [], "the lease itself has run out");
  await updateLease(lease.leaseId, { status: "released" }, env);
  const bound = readAccountBinding("block:peer", env);
  assert.equal(bound.state, "found");
  const binding = bound.state === "found" ? bound.binding : null;
  assert.deepEqual([binding?.account, binding?.folder, binding?.identity, binding?.pid], ["personal", "/folders/personal", "acct-personal", 4242]);
  assert.throws(() => recheckAccount("codex", binding, env), /no longer signed in\. Nothing was sent/);
  assert.equal(readAccountBinding("block:other", env).state, "none");
  // The record of leases is damaged and put aside by the next spawn. This pane's record is untouched by that.
  writeFileSync(join(getStateRoot(env), "leases.json"), "{half");
  await createPreSpawnLease({ hostId: "host-1", serverInstanceId: "instance-1", sessionId: "session-1", harness: "codex", cwd: process.cwd(), ephemeral: false }, env);
  assert.equal(readAccountBinding("block:peer", env).state, "found");
  // A record that is there and can't be read is never the same as no record.
  writeFileSync(join(getStateRoot(env), "account-bindings", "block_peer.json"), "{half");
  assert.equal(readAccountBinding("block:peer", env).state, "damaged");
  writeFileSync(join(getStateRoot(env), "account-bindings", "block_peer.json"), JSON.stringify({ account: "personal" }));
  assert.equal(readAccountBinding("block:peer", env).state, "damaged");

  // The right to remove an abandoned lock is taken once. A second waiter that saw the same abandoned owner can't
  // remove what is there now.
  addAccount("company", { usual: true }, env);
  const lock = `${getAccountsPath(env)}.lock`;
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `${2 ** 30}:gone`);
  addAccount("first", { harnesses: ["codex"] }, env);
  assert.equal(existsSync(`${lock}.taken-${2 ** 30}-gone`), true);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `${2 ** 30}:gone`);
  assert.throws(() => addAccount("second", { harnesses: ["codex"] }, env), /still changing the names.*If none is running, remove .*accounts\.json\.lock/);
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), `${2 ** 30}:gone`, "it was not removed a second time");
  spawnSync("rm", ["-r", lock]);
});

test("where the note can't be, nobody is asked anything; where it can't be reached, that is said", async () => {
  // Settings sent to nowhere, as some sandboxes do: no note can exist there, and launches go on as always.
  const nowhere: NodeJS.ProcessEnv = { ...process.env, ...home(), XDG_CONFIG_HOME: "/dev/null" };
  assert.equal(shellAccount("codex", nowhere), undefined);
  assert.equal((await runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: nowhere })).replyMarkdown, "home=usual");
  // The settings folder itself is a link to a place that is not there right now.
  const env = home();
  addAccount("company", { usual: true }, env);
  const away = tempDir("rex-agents-away-");
  spawnSync("mv", [join(env.XDG_CONFIG_HOME!, "rex-agents"), join(away, "kept")]);
  symlinkSync(join(away, "kept"), join(env.XDG_CONFIG_HOME!, "rex-agents"));
  assert.equal(shellAccount("codex", env), "company");
  spawnSync("mv", [join(away, "kept"), join(away, "moved")]);
  assert.throws(() => shellAccount("codex", env), /can't be read/);
  // Relative settings still give whole paths, and an account that works.
  const dir = tempDir("rex-agents-acct-");
  const rel = spawnSync(process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), "account", "add", "me", "--harness", "codex", "--json"], {
    encoding: "utf8",
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: "relconf", XDG_DATA_HOME: "reldata" },
  });
  assert.equal(rel.status, 0, rel.stderr);
  assert.equal(JSON.parse(rel.stdout).accounts[0].home, join(dir, "reldata", "rex-agents", "accounts", "codex", "me"));
});

test("what was recorded and can't be used is neither trusted nor thrown away", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "atlas-123");
  adoptAccount("personal", ["codex"], env);
  // A number that only begins like a word for a key is a number.
  assert.equal(listProfiles(env).find((row) => row.account === "personal")?.state, "ok");
  // By hand, something that is not a number is put where the number was. The folder's sign-in then changes.
  const path = getAccountsPath(env);
  const edit = (change: (note: any) => void) => {
    const note = JSON.parse(readFileSync(path, "utf8"));
    change(note);
    writeFileSync(path, JSON.stringify(note));
  };
  edit((note) => (note.profiles.codex.personal.identity = { org: "o-1", user: "u-1" }));
  signIn(env, "codex", "personal", "acct-somebody");
  const moved = { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) };
  assert.equal(listProfiles(env).find((row) => row.account === "personal")?.state, "unknown");
  assert.throws(() => shellLaunch("codex", moved), /Can't tell who is signed in/);
  // An unrelated change keeps what was written there.
  addAccount("client", { harnesses: ["claude"] }, env);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).profiles.codex.personal.identity, { org: "o-1", user: "u-1" });
  // Adopting records a number in its place.
  adoptAccount("personal", ["codex"], env);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).profiles.codex.personal.identity, "acct-somebody");

  // A record whose account is gone from the note is not written over by add.
  edit((note) => delete note.accounts.personal);
  assert.throws(() => addAccount("personal", { harnesses: ["codex"] }, env), /already has a codex entry for "personal" that this version doesn't understand/);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).profiles.codex.personal.identity, "acct-somebody");
  // A list where names belong is not changed at all.
  edit((note) => (note.accounts = ["keep me"]));
  const before = readFileSync(path, "utf8");
  assert.throws(() => addAccount("other", { harnesses: ["codex"] }, env), /"accounts" in .* is not in a form this version can change/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("a sign-in that can't be reached is not nobody, also at Claude and through links", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  const claude = getAccountHome("claude", "personal", env);
  const codex = getAccountHome("codex", "personal", env);
  const state = (harness: string) => listProfiles(env).find((row) => row.account === "personal" && row.harness === harness)?.state;
  // Claude keeps the credential itself in another file of that folder. As a link it could be anybody's.
  symlinkSync(join(env.HOME!, ".claude.json"), join(claude, ".credentials.json"));
  assert.equal(state("claude"), "unknown");
  spawnSync("rm", [join(claude, ".credentials.json")]);
  assert.equal(state("claude"), "ok");
  // A folder that may not be entered.
  if (process.getuid?.() !== 0) {
    chmodSync(claude, 0o000);
    try {
      assert.equal(state("claude"), "unknown");
    } finally {
      chmodSync(claude, 0o700);
    }
  }
  // The list and a switch say the same about a folder that is a link.
  spawnSync("mv", [codex, `${codex}-real`]);
  symlinkSync(`${codex}-real`, codex);
  assert.equal(state("codex"), "unknown");
  assert.throws(() => accountShellLines("personal", ["codex"], env), /This shell was not moved to "personal"/);
  spawnSync("rm", [codex]);
  spawnSync("mv", [`${codex}-real`, codex]);
  // The folder reached through a link from somewhere else is still that account's folder.
  const link = join(env.HOME!, "lk");
  symlinkSync(codex, link);
  assert.equal(shellAccount("codex", { ...env, CODEX_HOME: link }), "personal");
  assert.equal(whichAccounts({ ...env, CODEX_HOME: link }).find((row) => row.harness === "codex")?.account, "personal");
  // A file where a new account's folder would be.
  mkdirSync(join(getAccountHome("codex", "work", env), ".."), { recursive: true });
  writeFileSync(getAccountHome("codex", "work", env), "my notes");
  assert.throws(() => addAccount("work", { harnesses: ["codex"] }, env), /is there and is not a folder\. Nothing was changed/);
});

test("what the screen says starts nothing, starts nothing", () => {
  // personal was made and never adopted, and the company sign-in is in its folder.
  const env: NodeJS.ProcessEnv = { ...home() };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-company");
  const moved = { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) };
  assert.deepEqual([whichAccounts(moved).find((row) => row.harness === "codex")?.state, whichAccounts(moved).find((row) => row.harness === "codex")?.signedInAs], ["other", "company"]);
  assert.throws(() => shellLaunch("codex", moved), /signed in as "company"/);
  // With a key in that shell the harness is used with the key, and nothing holds it.
  assert.equal(shellLaunch("codex", { ...moved, CODEX_API_KEY: "invented-key-never-shown" }), undefined);
  // Somebody who never named an account gets the command they always got, whatever their shell has set.
  assert.deepEqual(shellFolderPrefix("codex", { ...home(), CODEX_HOME: "/the/callers/own" }), []);
  // Claude's other ways of signing in are named and left out like keys.
  const fed = { ...env, ANTHROPIC_FEDERATION_RULE_ID: "invented-rule", ANTHROPIC_IDENTITY_TOKEN: "invented-token-never-shown" };
  assert.deepEqual(accountOverrides("claude", fed), ["ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_FEDERATION_RULE_ID"]);
  assert.ok(accountShellLines("company", ["claude"], fed).includes("unset ANTHROPIC_IDENTITY_TOKEN"));
});

test("the commands say all of it, and take only what they are given", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  addAccount("second", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "second", "acct-personal");
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...extra } });
  // A second word after rm is not a harness to forget alone.
  const rm = run(["account", "rm", "personal", "codex"]);
  assert.equal(rm.status, 1);
  assert.match(rm.stderr, /account rm takes one name and forgets it on every harness\. "codex" was not expected\. Nothing was changed/);
  assert.ok(readAccounts(env).profiles.claude?.personal);
  // A sign-in that already has a name: the advice doesn't send anybody to adopt, which would refuse.
  const list = run(["account", "list"], { CODEX_API_KEY: "invented-key-never-shown" });
  const about = list.stdout.split("\n").filter((line) => line.includes('"second"') || line.includes("adopt second"));
  assert.ok(about.some((line) => line.includes('signed in to codex for "second"')) && !about.some((line) => line.includes("adopt")), list.stdout);
  // The list says a key in the shell too.
  assert.match(list.stdout, /CODEX_API_KEY is set in this shell/);
  assert.doesNotMatch(list.stdout + list.stderr, /invented-key/);
  // The short answer is about this shell, and says in one line when another of the names is not as recorded.
  assert.match(run(["account"]).stdout, /Not as recorded: "second"\. See: rex-agents account list/);
  // A switch that can't happen says everything that is wrong, and that nothing was moved.
  signIn(env, "claude", "personal", "org-stranger");
  signIn(env, "codex", "personal", "acct-stranger");
  const moved = run(["account", "env", "personal"]);
  assert.equal(moved.status, 1);
  assert.equal(moved.stdout, "");
  assert.match(moved.stderr, /This shell was not moved to "personal"\.\n\s+claude for "personal" is signed in as an account without a name.*\n\s+codex for "personal"/);
  assert.doesNotMatch(moved.stderr, /Nothing was started/);
});

test("the switch takes its options in any order, and works in a strict shell", () => {
  const dir = tempDir("rex-agents-acct-");
  const env: NodeJS.ProcessEnv = { ...home() };
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "rex-agents"), `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), "dist", "src", "cli.js")}" "$@"\n`, { mode: 0o755 });
  const sh = (flags: string[], script: string) =>
    spawnSync("bash", [...flags, "-c", `${ACCOUNT_SHELL_FUNCTION}\n${script}`], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME },
    });
  const folder = getAccountHome("codex", "personal", env);
  const first = sh([], 'acct use --harness codex personal >/dev/null; printf "%s|%s" "$?" "${CODEX_HOME:-unset}"');
  assert.equal(first.stdout, `0|${folder}`, first.stderr);
  const strict = sh(["-u"], 'acct >/dev/null && acct use personal >/dev/null && printf "%s" "$CODEX_HOME"');
  assert.equal(strict.stdout, folder, strict.stderr);
});

test("what the note says and isn't understood is never read as nobody or no name", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const folder = getAccountHome("codex", "personal", env);
  const path = getAccountsPath(env);
  const good = readFileSync(path, "utf8");
  const edit = (change: (note: any) => void) => {
    const note = JSON.parse(good);
    change(note);
    writeFileSync(path, JSON.stringify(note));
  };
  const moved = { ...env, CODEX_HOME: folder };
  const run = (from: NodeJS.ProcessEnv) => runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: from });
  // Each of these leaves the personal folder without a name that this version can use.
  const damage: [string, (note: any) => void, RegExp][] = [
    ["a folder written with a tilde", (note) => (note.profiles.codex.personal.home = "~/accounts/personal"), /profiles\.codex\.personal/],
    ["a folder left out", (note) => delete note.profiles.codex.personal.home, /profiles\.codex\.personal/],
    ["a record whose account is gone", (note) => delete note.accounts.personal, /profiles\.codex\.personal/],
    ["a list where the harness's names belong", (note) => (note.profiles.codex = ["x"]), /profiles\.codex/],
    ["a list where the accounts belong", (note) => (note.accounts = ["x"]), /accounts/],
    ["text where an account belongs", (note) => (note.accounts.personal = "my own plan, renews in March"), /profiles\.codex\.personal/],
  ];
  for (const [what, change, where] of damage) {
    edit(change);
    assert.match(noteTrouble(env).join(" "), where, what);
    // A stranger is in that folder and the shell is on it. It can't be told whose folder it is: nothing starts.
    signIn(env, "codex", "personal", "acct-stranger");
    await assert.rejects(run(moved), /doesn't understand, so it can't be told which account this shell is on.*Nothing was started/s, what);
    assert.throws(() => shellLaunch("codex", moved, "pane"), /can't be told which account/, what);
    // A pane's command still carries the caller's folder, as for anybody who uses accounts.
    assert.deepEqual(shellFolderPrefix("codex", moved), ["/usr/bin/env", `CODEX_HOME=${folder}`], what);
    // A switch moves nothing while it can't say where each harness would be left.
    assert.throws(() => accountShellLines("company", undefined, env), /This shell was not moved to "company"/, what);
    signIn(env, "codex", "personal", "acct-personal");
  }
  // Text where an account belongs comes back untouched from an unrelated change.
  edit((note) => (note.accounts.personal = "my own plan, renews in March"));
  addAccount("client", { harnesses: ["claude"] }, env);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).accounts.personal, "my own plan, renews in March");
  // Somebody who never named anything for a harness is still asked nothing about it.
  writeFileSync(path, good);
  assert.equal(shellLaunch("pi", { ...env, PI_CODING_AGENT_DIR: "/somewhere/else" }), undefined);

  // The screens say that the note is not understood, and call nothing fine meanwhile.
  edit((note) => (note.profiles.codex = ["x"]));
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  for (const args of [["account"], ["account", "list"]]) {
    const out = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME } });
    assert.equal(out.status, 1, args.join(" "));
    assert.match(out.stdout, /The note says things this version doesn't understand: profiles\.codex\./);
    assert.doesNotMatch(out.stdout, /No accounts are named yet/);
  }
});

test("a key excuses a launch only where the key gets there", async () => {
  // personal was made and never adopted, the company sign-in is in its folder, and the shell has a key.
  const env: NodeJS.ProcessEnv = { ...process.env, ...home(), CODEX_API_KEY: "invented-key-never-shown" };
  delete env.CODEX_HOME;
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-company");
  const moved = { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) };
  // Headless, the key goes along: that is how this harness is used here.
  assert.equal(shellLaunch("codex", moved, "headless"), undefined);
  // A pane inherits nothing from the caller. There the company sign-in would be what runs, and that is refused.
  assert.throws(() => shellLaunch("codex", moved, "pane"), /signed in as "company"/);
  const rex = new CliRexClient({ binaryPath: process.execPath });
  let opened = false;
  Object.assign(rex, {
    whoami: () => ({ host_id: "host-1", instance_id: "instance-1", block_id: "block:caller", session_id: "session-1" }),
    listSessions: () => [{ session_id: "session-1" }],
    openWindow: () => ((opened = true), { block_id: "block:new" }),
  });
  await assert.rejects(openPeerPaneInRex(rex, echoingCodex(), { harness: "codex", cwd: process.cwd(), env: moved }), /signed in as "company"/);
  assert.equal(opened, false);
  // A variable that a headless peer is started without excuses nothing.
  const claude = { ...env, CLAUDE_CODE_OAUTH_TOKEN: "invented-token-never-shown" };
  addAccount("side", { harnesses: ["claude"] }, claude);
  writeFileSync(join(getAccountHome("claude", "side", claude), ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-company" } }));
  assert.throws(() => shellLaunch("claude", { ...claude, CLAUDE_CONFIG_DIR: getAccountHome("claude", "side", claude) }, "headless"), /signed in as "company"/);
});

test("two names for one place, a peer's record without its number, and a folder that isn't one", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const folder = getAccountHome("codex", "personal", env);
  // The usual folder is a link to personal's. The shell was moved to personal: the folder as written decides.
  spawnSync("mv", [join(env.HOME!, ".codex"), join(env.HOME!, ".codex-kept")]);
  symlinkSync(folder, join(env.HOME!, ".codex"));
  assert.equal(shellAccount("codex", { ...env, CODEX_HOME: folder }), "personal");
  assert.equal(shellAccount("codex", env), "company");
  // Through a third path both names lead to the one place. Then nobody can tell which is meant.
  const link = join(env.HOME!, "lk");
  symlinkSync(folder, link);
  assert.equal(shellAccount("codex", { ...env, CODEX_HOME: link }), undefined);
  assert.throws(() => shellLaunch("codex", { ...env, CODEX_HOME: link }), /Two codex accounts lead to the folder this shell is on/);
  // A peer's record that names an account and not the sign-in that was checked holds its prompts back.
  assert.throws(() => recheckAccount("codex", { account: "personal", folder, usual: false, identity: null, unchecked: false }, env), /can't be told whether it changed\. Nothing was sent/);
  recheckAccount("pi", { account: "personal", folder: getAccountHome("pi", "personal", env), usual: false, identity: null, unchecked: true }, env);
  // Pi can't be checked, but its folder has to be there and be a folder.
  spawnSync("rmdir", [getAccountHome("pi", "personal", env)]);
  assert.throws(() => resolveAccountLaunch("pi", "personal", env), /The pi folder of "personal" is not there, is not a folder or can't be opened/);
  // A folder without a name that holds a sign-in with one says which plan that is.
  const somewhere = tempDir("rex-agents-elsewhere-");
  writeFileSync(join(somewhere, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-personal" } }));
  const row = whichAccounts({ ...env, CODEX_HOME: somewhere }).find((one) => one.harness === "codex");
  assert.deepEqual([row?.account, row?.state, row?.signedInAs], [null, "unnamed", "personal"]);
});

test("every launch gets exactly one answer, and only a proof, a key that arrives or a plain word starts it", async () => {
  const kinds = (from: NodeJS.ProcessEnv, more: { account?: string; asIs?: boolean } = {}) =>
    (["pane", "headless"] as const).map((how) => decideLaunch("codex", { how, ...more }, from).kind).join(" / ");
  // Nothing is named: nothing is asked and nothing changes, whatever the shell has set.
  const bare: NodeJS.ProcessEnv = { ...home(), CODEX_HOME: "/the/callers/own", CODEX_API_KEY: "invented-key-never-shown" };
  assert.equal(kinds(bare), "not_in_use / not_in_use");
  assert.deepEqual(paneLaunch("codex", {}, bare).prefix, []);
  // What a named start takes away is read from the environment it was given, not from this program's own.
  {
    const given = home();
    addAccount("company", { usual: true, harnesses: ["claude"] }, given);
    assert.equal(process.env.CLAUDE_CODE_USE_SOMECLOUD, undefined);
    const words = paneLaunch("claude", { account: "company" }, { ...given, CLAUDE_CODE_USE_SOMECLOUD: "1" }).prefix;
    assert.ok(words.includes("CLAUDE_CODE_USE_SOMECLOUD") && words[words.indexOf("CLAUDE_CODE_USE_SOMECLOUD") - 1] === "-u", words.join(" "));
    assert.ok(!paneLaunch("claude", { account: "company" }, given).prefix.includes("CLAUDE_CODE_USE_SOMECLOUD"));
  }
  assert.equal(decideLaunch("agy", { how: "pane" }, bare).kind, "not_in_use");
  assert.match(JSON.stringify(decideLaunch("agy", { how: "pane", account: "personal" }, bare)), /refused.*No accounts for \\"agy\\"/);

  const env: NodeJS.ProcessEnv = { ...home() };
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  const folder = getAccountHome("codex", "personal", env);
  const moved = { ...env, CODEX_HOME: folder };
  // Proven: the usual account. Certainly none of them: a folder that has no name.
  assert.equal(kinds(env), "proven / proven");
  assert.equal(kinds({ ...env, CODEX_HOME: "/the/callers/own" }), "unnamed / unnamed");
  assert.deepEqual(paneLaunch("codex", {}, { ...env, CODEX_HOME: "/the/callers/own" }).prefix, ["/usr/bin/env", "CODEX_HOME=/the/callers/own"]);

  // Nobody is signed in to the account the shell is on. That is refused, and says the two ways on.
  assert.equal(kinds(moved), "refused / refused");
  const why = decideLaunch("codex", { how: "headless" }, moved);
  assert.match(why.kind === "refused" ? why.reason : "", /Nobody is signed in to codex for "personal"\. Sign in once: .*\nOr start there as it is, whoever is signed in: add --as-is/);
  // A key that Codex really reads, in a peer that really gets it. The name other tools use for their key is neither.
  assert.equal(kinds({ ...moved, CODEX_API_KEY: "invented-key-never-shown" }), "refused / key");
  assert.equal(kinds({ ...moved, OPENAI_API_KEY: "invented-key-never-shown" }), "refused / refused");
  // The plain word. It was said, so it decides, also where a key would have: the peer then runs without that key.
  assert.equal(kinds(moved, { asIs: true }), "as_is / as_is");
  assert.equal(kinds({ ...moved, CODEX_API_KEY: "invented-key-never-shown" }, { asIs: true }), "as_is / as_is");
  // By name the same, and a key excuses nothing: a named account is started without keys.
  assert.equal(kinds(env, { account: "personal" }), "refused / refused");
  assert.equal(kinds({ ...env, CODEX_API_KEY: "invented-key-never-shown" }, { account: "personal" }), "refused / refused");
  assert.equal(kinds(env, { account: "personal", asIs: true }), "as_is / as_is");
  assert.equal(kinds(env, { account: "nobody" }), "refused / refused");

  // Somebody is signed in and nobody recorded who: refused, with the way to record it.
  signIn(env, "codex", "personal", "acct-personal");
  const unrecorded = decideLaunch("codex", { how: "pane" }, moved);
  assert.match(unrecorded.kind === "refused" ? unrecorded.reason : "", /never recorded.*rex-agents account adopt personal codex/);
  adoptAccount("personal", ["codex"], env);
  assert.equal(kinds(moved), "proven / proven");
  // Somebody else in a recorded folder: neither a key nor the plain word starts that.
  signIn(env, "codex", "personal", "acct-somebody");
  assert.equal(kinds({ ...moved, CODEX_API_KEY: "invented-key-never-shown" }, { asIs: true }), "refused / refused");

  // As it is, a peer runs in the account's folder without the shell's keys, and the launch says nothing was checked.
  signIn(env, "codex", "personal", "acct-personal");
  spawnSync("rm", [join(folder, "auth.json")]);
  const keyed = { ...process.env, ...moved, CODEX_API_KEY: "invented-key-never-shown", OPENAI_API_KEY: "invented-key-never-shown" };
  const run = (asIs: boolean) => runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", account: "personal", asIs, env: keyed });
  await assert.rejects(run(false), /Nobody is signed in to codex for "personal"/);
  assert.equal((await run(true)).replyMarkdown, `home=${folder}`);
  // Without a name the key is how this harness is used here, and it goes along untouched.
  assert.equal((await runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: keyed })).replyMarkdown, `home=${folder} key`);
});

test("how each harness signs in is read from its own files, one kind of sign-in at a time", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  const state = (harness: string) => listProfiles(env).find((row) => row.account === "personal" && row.harness === harness)?.state;
  const codex = (content: unknown) => writeFileSync(join(getAccountHome("codex", "personal", env), "auth.json"), JSON.stringify(content));
  // A ChatGPT sign-in that also got a key from its sign-in: Codex uses the tokens, and so the number counts.
  codex({ auth_mode: "chatgpt", OPENAI_API_KEY: "invented", tokens: { account_id: "acct-personal" } });
  assert.equal(state("codex"), "ok");
  codex({ auth_mode: "chatgpt", tokens: {} });
  assert.equal(state("codex"), "unknown");
  // Any other way in says no number. For a recorded account that is "can't tell who".
  for (const mode of ["apikey", "ApiKey", "personalAccessToken", "bedrockApiKey"]) {
    codex({ auth_mode: mode, OPENAI_API_KEY: "invented", personal_access_token: "invented", tokens: { account_id: "acct-personal" } });
    assert.equal(state("codex"), "unknown", mode);
  }
  // No file at all: the sign-in may be in the system's keyring, which can't be read. Not proven, so not started.
  spawnSync("rm", [join(getAccountHome("codex", "personal", env), "auth.json")]);
  assert.equal(state("codex"), "signed_out");
  assert.equal(decideLaunch("codex", { how: "pane" }, { ...env, CODEX_HOME: getAccountHome("codex", "personal", env) }).kind, "refused");

  // Claude's credentials file keeps other things too. Only a Claude sign-in in it counts as one.
  const claude = getAccountHome("claude", "personal", env);
  spawnSync("rm", [join(claude, ".claude.json")]);
  writeFileSync(join(claude, ".credentials.json"), JSON.stringify({ mcpOAuth: { some: "server" } }));
  assert.equal(state("claude"), "signed_out");
  writeFileSync(join(claude, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "invented" } }));
  assert.equal(state("claude"), "unknown");
  writeFileSync(join(claude, ".credentials.json"), "{half");
  assert.equal(state("claude"), "unknown");
});

test("two names for one sign-in are not both fine, and add never writes over somebody's own words", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const path = getAccountsPath(env);
  const edit = (change: (note: any) => void) => {
    const note = JSON.parse(readFileSync(path, "utf8"));
    change(note);
    writeFileSync(path, JSON.stringify(note));
  };
  // By hand, the company's number is put under personal too, and the company signs in to personal's folder.
  edit((note) => (note.profiles.codex.personal.identity = "acct-company"));
  signIn(env, "codex", "personal", "acct-company");
  const states = listProfiles(env).filter((row) => row.harness === "codex").map((row) => `${row.account}:${row.state}`);
  assert.deepEqual(states, ["company:unknown", "personal:unknown"]);
  assert.throws(() => resolveAccountLaunch("codex", "personal", env), /Can't tell who is signed in/);

  // Text kept under a name in the note is somebody's own. add for that name leaves it alone.
  edit((note) => (note.accounts.team = "renews in March, ask the office"));
  const before = readFileSync(path, "utf8");
  assert.throws(() => addAccount("team", { harnesses: ["pi"] }, env), /already has something under the name "team" that this version doesn't understand/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("the account screen says what a peer started from this shell would do", () => {
  const env = home();
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...extra } });
  const folder = getAccountHome("codex", "personal", env);
  // On the proven usual account there is nothing to add.
  const fine = run(["account"]);
  assert.equal(fine.status, 0);
  assert.doesNotMatch(fine.stdout, /peer started from this shell/);
  assert.deepEqual(JSON.parse(run(["account", "--json"]).stdout).harnesses.find((row: any) => row.harness === "codex").peers, { pane: "proven", headless: "proven", why: null, keys: [] });
  // The shell is on an account nobody is signed in to.
  const out = run(["account"], { CODEX_HOME: folder });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /A codex peer started from this shell is refused\. Nobody is signed in to codex for "personal"\.[\s\S]*add --as-is/);
  // With a key that Codex reads, a peer without a pane uses the key. A pane gets nothing from the shell.
  const keyed = run(["account"], { CODEX_HOME: folder, CODEX_API_KEY: "invented-key-never-shown" });
  assert.match(keyed.stdout, /A codex peer started from this shell without a pane uses CODEX_API_KEY, not a sign-in\. In a pane it is refused/);
  assert.doesNotMatch(keyed.stdout + keyed.stderr, /invented-key/);
  // The option is for new peers on this machine.
  assert.match(run(["ask", "@somebody", "hello", "--as-is"]).stderr, /--as-is applies only to new:<harness> launches/);
  assert.match(run(["spawn", "codex", "--as-is", "--host", "elsewhere"]).stderr, /--as-is is about account folders on this machine/);
  assert.match(run(["help", "ask"]).stdout, /--as-is/);
});

test("a pane's record of what it was started with is written before anything is sent to it", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  delete env.CODEX_HOME;
  env.XDG_STATE_HOME = join(env.HOME!, ".local", "state");
  delete env.REX_AGENTS_STATE_DIR;
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  const rex = new CliRexClient({ binaryPath: process.execPath });
  let block = 0;
  Object.assign(rex, {
    whoami: () => ({ host_id: "host-1", instance_id: "instance-1", block_id: "block:caller", session_id: "session-1" }),
    listSessions: () => [{ session_id: "session-1" }],
    openWindow: () => ({ window_id: "window:1", block_ids: [`block:new-${(block += 1)}`] }),
  });
  const open = (more: { account?: string; asIs?: boolean }) => openPeerPaneInRex(rex, echoingCodex(), { harness: "codex", cwd: process.cwd(), env, ...more });
  // Proven: the folder by its whole path, also for the usual one, and the number that was checked.
  await open({ account: "company" });
  const first = readAccountBinding("block:new-1", env);
  assert.deepEqual(first.state === "found" ? [first.binding.account, first.binding.folder, first.binding.usual, first.binding.identity, first.binding.unchecked] : first, ["company", join(env.HOME!, ".codex"), true, "acct-company", false]);
  // As it is: recorded as not checked, so its prompts are not held to a sign-in nobody looked at.
  await open({ account: "personal", asIs: true });
  const second = readAccountBinding("block:new-2", env);
  assert.deepEqual(second.state === "found" ? [second.binding.account, second.binding.identity, second.binding.unchecked] : second, ["personal", null, true]);
  // Refused: no pane, no record.
  await assert.rejects(open({ account: "personal" }), /Nobody is signed in to codex for "personal"/);
  assert.equal(block, 2);
});

test("what the reviewers of the rebuild found stays found", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home() };
  delete env.CODEX_HOME;
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", ["codex"], env);
  const folder = getAccountHome("codex", "personal", env);
  const path = getAccountsPath(env);
  const good = readFileSync(path, "utf8");
  const edit = (change: (note: any) => void) => {
    const note = JSON.parse(good);
    change(note);
    writeFileSync(path, JSON.stringify(note));
  };

  // The usual folder is the caller's, whatever home the Rex server was started with: a pane is told.
  const usual = paneLaunch("codex", { account: "company" }, env).prefix;
  assert.ok(usual.includes(`HOME=${env.HOME}`), usual.join(" "));
  assert.ok(!paneLaunch("codex", { account: "personal" }, env).prefix.some((word) => word.startsWith("HOME=")));
  // The words are run as Rex runs them, from a server with another home and another folder set: what counts is
  // what the program then finds, not which words are there.
  const started = (prefix: string[]) =>
    spawnSync(prefix[0]!, [...prefix.slice(1), process.execPath, "-e", "console.log(process.env.HOME + '|' + (process.env.CODEX_HOME ?? 'unset') + '|' + (process.env.CODEX_API_KEY ?? 'no key'))"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: "/the/servers/home", CODEX_HOME: "/the/servers/own", CODEX_API_KEY: "invented-key-never-shown" },
    });
  const onUsual = started(usual);
  assert.equal(onUsual.status, 0, onUsual.stderr);
  assert.equal(onUsual.stdout.trim(), `${env.HOME}|unset|no key`);
  assert.equal(started(paneLaunch("codex", { account: "personal" }, env).prefix).stdout.trim(), `/the/servers/home|${folder}|no key`);
  assert.equal(started(paneLaunch("codex", {}, { ...env, CODEX_HOME: "/the/callers/own" }).prefix).stdout.trim(), "/the/servers/home|/the/callers/own|invented-key-never-shown");

  // A folder written relative to where the shell stands still means that place when the peer starts elsewhere.
  const elsewhere = { ...env, CODEX_HOME: "profiles/current" };
  const from = decideLaunch("codex", { how: "headless" }, elsewhere);
  assert.deepEqual(from.kind === "unnamed" ? from.folder : from, join(process.cwd(), "profiles", "current"));
  assert.equal((await runHeadlessPeer(echoingCodex(), { harness: "codex", cwd: process.cwd(), prompt: "ping", env: elsewhere })).replyMarkdown, `home=${join(process.cwd(), "profiles", "current")}`);

  // Two names written for one folder: nobody can tell which is meant, from the shell or by name, as it is or not.
  edit((note) => (note.profiles.codex.other = { home: folder, identity: "acct-other" }) && (note.accounts.other = { label: "Other" }));
  for (const asIs of [false, true]) {
    assert.match(JSON.stringify(decideLaunch("codex", { how: "pane", asIs }, { ...env, CODEX_HOME: folder })), /refused.*Two codex accounts lead to the folder/);
    assert.match(JSON.stringify(decideLaunch("codex", { how: "pane", account: "personal", asIs }, env)), /refused.*have the same codex folder/);
  }
  // Something in the note that isn't understood is not lifted by "as it is" either.
  edit((note) => (note.profiles.codex.personal.home = "~/somewhere"));
  assert.equal(decideLaunch("codex", { how: "pane", asIs: true }, { ...env, CODEX_HOME: folder }).kind, "refused");
  writeFileSync(path, good);

  // Claude: an older file in the folder says who, when it is there. And the usual folder's two files must agree.
  addAccount("side", { harnesses: ["claude"] }, env);
  const claude = getAccountHome("claude", "side", env);
  writeFileSync(join(claude, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-side" } }));
  adoptAccount("side", ["claude"], env);
  const state = (account: string) => listProfiles(env).find((row) => row.account === account && row.harness === "claude")?.state;
  assert.equal(state("side"), "ok");
  writeFileSync(join(claude, ".config.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
  assert.equal(state("side"), "other");
  assert.equal(state("company"), "ok");
  writeFileSync(join(env.HOME!, ".claude", ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
  assert.equal(state("company"), "unknown");

  // A record of a pane counts for another program in that pane too, unless that one can be seen in another folder.
  const record = { folder, pid: process.pid + 100000 };
  if (existsSync(`/proc/${process.pid}/environ`)) {
    assert.equal(stillThatPeer("codex", record, process.pid, env), false, "this test runs with another folder than the record's");
  }
  assert.equal(stillThatPeer("codex", record, 2 ** 30, env), true, "a program whose folder can't be seen is still held to it");
  // A program that was restarted in that pane with the same folder, whole or relative to where it stands.
  if (existsSync(`/proc/${process.pid}/environ`)) {
    for (const [cwd, told] of [[process.cwd(), folder], [join(folder, ".."), "personal"]] as const) {
      const child = spawnSync(process.execPath, ["-e", `const { stillThatPeer } = await import(${JSON.stringify(join(process.cwd(), "dist", "src", "core", "accounts.js"))}); console.log(stillThatPeer("codex", { folder: ${JSON.stringify(folder)}, pid: 1 }, process.pid));`, "--input-type=module"], {
        encoding: "utf8",
        cwd,
        env: { PATH: process.env.PATH, HOME: env.HOME, CODEX_HOME: told },
      });
      assert.equal(child.stdout.trim(), "true", `${told}: ${child.stderr}`);
    }
  }
  assert.equal(stillThatPeer("codex", { folder }, process.pid, env), true);
  assert.equal(stillThatPeer("codex", { folder, pid: process.pid }, process.pid, env), true);

  // A record is not cleared away by age while its program runs, and one that can't be reached is not "none".
  env.XDG_STATE_HOME = join(env.HOME!, ".local", "state");
  delete env.REX_AGENTS_STATE_DIR;
  const base = { harness: "codex", account: "personal", folder, usual: false, identity: "acct-personal", unchecked: false };
  writeAccountBinding({ ...base, blockId: "block:alive", pid: process.pid }, env);
  writeAccountBinding({ ...base, blockId: "block:gone", pid: 2 ** 30 }, env);
  const dir = join(getStateRoot(env), "account-bindings");
  const longAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  for (const name of ["block_alive.json", "block_gone.json"]) utimesSync(join(dir, name), longAgo, longAgo);
  writeAccountBinding({ ...base, blockId: "block:recent", pid: 2 ** 30 }, env);
  writeAccountBinding({ ...base, blockId: "block:new", pid: process.pid }, env);
  assert.equal(readAccountBinding("block:alive", env).state, "found");
  assert.equal(readAccountBinding("block:gone", env).state, "none");
  // A record whose first program is gone stays while its pane was used lately: the program may have been restarted.
  assert.equal(readAccountBinding("block:recent", env).state, "found");
  if (process.getuid?.() !== 0) {
    chmodSync(dir, 0o000);
    try {
      assert.equal(readAccountBinding("block:alive", env).state, "damaged");
    } finally {
      chmodSync(dir, 0o700);
    }
  }
});

/** A usual Claude and Codex folder with settings, skills, conversations and everything that signs in. */
function lived(env: NodeJS.ProcessEnv): { claude: string; codex: string; pi: string } {
  const claude = join(env.HOME!, ".claude");
  const codex = join(env.HOME!, ".codex");
  const pi = join(env.HOME!, ".pi", "agent");
  mkdirSync(join(claude, "skills", "deploy"), { recursive: true });
  mkdirSync(join(claude, "projects", "-work-shop-api"), { recursive: true });
  mkdirSync(join(claude, "plugins"));
  mkdirSync(join(claude, "statsig"));
  mkdirSync(join(claude, "backups"));
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "dark" }));
  writeFileSync(join(claude, "CLAUDE.md"), "be brief\n");
  writeFileSync(join(claude, "projects", "-work-shop-api", "talk.jsonl"), "{}\n");
  // What signs in, in old names and in names no version knows yet.
  for (const name of [".credentials.json", "auth-v2.json", "oauth.json", "token.json", "stats-cache.json"]) writeFileSync(join(claude, name), "{}");
  mkdirSync(join(codex, "sessions", "2026"), { recursive: true });
  mkdirSync(join(codex, "skills"));
  writeFileSync(join(codex, "config.toml"), 'model = "astra"\n');
  for (const name of [".credentials.json", "auth.lock", "auth-v2.json", "installation_id", "state_5.sqlite", "state_5.sqlite-wal", "session_index.jsonl", "memories_1.sqlite"]) writeFileSync(join(codex, name), "x");
  mkdirSync(join(pi, "skills"), { recursive: true });
  for (const name of ["auth.json", "mcp-auth.json", "settings.json", "mcp.json"]) writeFileSync(join(pi, name), "{}");
  return { claude, codex, pi };
}

function links(folder: string): string[] {
  return readdirSync(folder).filter((name) => lstatSync(join(folder, name)).isSymbolicLink()).sort();
}

test("a new account shares settings, skills and conversations, and nothing that signs in", () => {
  const env = home();
  const usual = lived(env);
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  const claude = getAccountHome("claude", "personal", env);
  const codex = getAccountHome("codex", "personal", env);

  // Every link is a name on the list, and leads to the entry of that name in the usual folder.
  for (const [harness, folder, hub] of [["claude", claude, usual.claude], ["codex", codex, usual.codex]] as const) {
    const made = links(folder);
    assert.ok(made.length >= 6, `${harness}: ${made.join(", ")}`);
    for (const name of made) {
      assert.ok(SHARED[harness]!.some((one) => one.name === name), `${harness} linked ${name}, which is not on the list`);
      assert.equal(readlinkSync(join(folder, name)), join(hub, name));
    }
  }
  for (const name of ["settings.json", "CLAUDE.md", "skills", "plugins", "projects"]) assert.ok(links(claude).includes(name), name);
  for (const name of ["config.toml", "skills", "sessions"]) assert.ok(links(codex).includes(name), name);
  // What signs in, a database, a cache: never, under any name. Not as a link and not as a copy.
  for (const name of [".credentials.json", "auth-v2.json", "oauth.json", "token.json", "stats-cache.json", "statsig", "backups"]) assert.equal(existsSync(join(claude, name)), false, name);
  for (const name of ["auth.json", ".credentials.json", "auth.lock", "auth-v2.json", "installation_id", "state_5.sqlite", "state_5.sqlite-wal", "session_index.jsonl", "memories_1.sqlite"]) assert.equal(existsSync(join(codex, name)), false, name);
  // Pi can't be checked, so its folder shares nothing.
  assert.deepEqual(readdirSync(getAccountHome("pi", "personal", env)), []);
  // No name on any list reads like a sign-in, a key store, a database or a lock.
  for (const [harness, names] of Object.entries(SHARED)) {
    for (const one of names) {
      assert.doesNotMatch(one.name, /auth|credential|token|secret|oauth|sqlite|\.lock$|^\.claude\.json|installation|cache/i, `${harness}: ${one.name}`);
    }
  }
  assert.deepEqual(SHARED.pi, []);

  // One settings file and one set of conversations, whichever account wrote them.
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "light" }));
  assert.equal(readFileSync(join(usual.claude, "settings.json"), "utf8"), '{"theme":"light"}');
  assert.equal(lstatSync(join(claude, "settings.json")).isSymbolicLink(), true);
  assert.equal(existsSync(join(claude, "projects", "-work-shop-api", "talk.jsonl")), true);
  // A folder that the harness makes later is made in the usual folder, so the two never grow one each.
  assert.equal(statSync(join(usual.claude, "todos")).isDirectory(), true);
  assert.equal(readlinkSync(join(claude, "todos")), join(usual.claude, "todos"));

  // What the usual folder gets later is linked at the next start there, and not before somebody is signed in.
  writeFileSync(join(usual.claude, "keybindings.json"), "{}");
  writeFileSync(join(usual.claude, "auth-v3.json"), "{}");
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  assert.equal(existsSync(join(claude, "keybindings.json")), false);
  paneLaunch("claude", { account: "personal" }, env);
  assert.equal(readlinkSync(join(claude, "keybindings.json")), join(usual.claude, "keybindings.json"));
  assert.equal(existsSync(join(claude, "auth-v3.json")), false);
  // The record of what was linked keeps the earlier names when a later start adds one: without them a link that
  // is written over later would pass for a file of the account's own.
  const onRecord = JSON.parse(readFileSync(join(claude, ".rex-agents-shared.json"), "utf8")).links as string[];
  for (const name of ["settings.json", "skills", "projects", "keybindings.json"]) assert.ok(onRecord.includes(name), `${name} fell off the record`);
  // The sign-in that was written there is still a file of the account's own, and still the one that is read.
  assert.equal(lstatSync(join(codex, "auth.json")).isFile(), true);
  assert.equal(decideLaunch("codex", { account: "personal", how: "pane" }, env).kind, "proven");
});

test("a file of the account's own is never replaced, and a link that was written over is said", () => {
  const env = { ...process.env, ...home() };
  const usual = lived(env);
  // A folder that was there before it got a name is somebody's: nothing is linked into it until they ask.
  const claude = getAccountHome("claude", "personal", env);
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, "CLAUDE.md"), "my own words\n");
  addAccount("personal", { harnesses: ["claude"] }, env);
  assert.deepEqual(links(claude), []);
  const [asked] = shareAccount("personal", ["claude"], {}, env);
  assert.deepEqual(asked!.own, ["CLAUDE.md"]);
  assert.ok(asked!.made.includes("settings.json"));
  assert.equal(readFileSync(join(claude, "CLAUDE.md"), "utf8"), "my own words\n");
  // Asking again changes nothing and says the same.
  const [again] = shareAccount("personal", ["claude"], {}, env);
  assert.deepEqual(again!.made, []);
  assert.deepEqual(again!.own, ["CLAUDE.md"]);
  assert.deepEqual(again!.shared, asked!.shared);

  // A program saves by writing a new file over the link. With other words in it, that is a split: said, and kept.
  rmSync(join(claude, "settings.json"));
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "sepia" }));
  assert.deepEqual(shareFolder("claude", usual.claude, claude, { dry: true }).diverged, ["settings.json"]);
  signIn(env, "claude", "personal", "org-personal");
  adoptAccount("personal", ["claude"], env);
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
  const list = run(["account", "list"]);
  assert.match(list.stdout, /"personal" on claude: settings\.json is no longer shared: something wrote a file of its own over the link/);
  assert.match(list.stdout, /"personal" on claude: its own, not shared: CLAUDE\.md/);
  const share = run(["account", "share", "personal"]);
  assert.equal(share.status, 1);
  assert.match(share.stdout, /settings\.json is no longer shared/);
  assert.equal(readFileSync(join(claude, "settings.json"), "utf8"), '{"theme":"sepia"}');
  assert.equal(readFileSync(join(usual.claude, "settings.json"), "utf8"), '{"theme":"dark"}');
  // A start there still happens, and says it beside the answer.
  const started = spawnSync(process.execPath, ["-e", `
    const { paneLaunch } = await import(${JSON.stringify(join(process.cwd(), "dist", "src", "core", "accounts.js"))});
    paneLaunch("claude", { account: "personal" }, process.env);
  `, "--input-type=module"], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
  assert.match(started.stderr, /claude for "personal" no longer shares settings\.json/);
  // With the same words in both, nothing is lost by linking it again.
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "dark" }));
  const mended = run(["account", "share", "personal"]);
  assert.equal(mended.status, 0, mended.stdout + mended.stderr);
  assert.match(mended.stdout, /linked again: settings\.json/);
  assert.equal(readlinkSync(join(claude, "settings.json")), join(usual.claude, "settings.json"));

  // A link in the account's folder that leads somewhere else is its own too. And the usual account shares with itself.
  rmSync(join(claude, "skills"));
  symlinkSync(tempDir("rex-agents-elsewhere-"), join(claude, "skills"));
  assert.ok(shareFolder("claude", usual.claude, claude, { dry: true }).own.includes("skills"));
  addAccount("company", { usual: true, harnesses: ["claude"] }, env);
  assert.match(run(["account", "share", "company"]).stdout, /"company" on claude is the usual folder itself/);
  assert.equal(run(["account", "share", "nobody"]).status, 1);
});

/** Only what names the invented home, for a command that must not see this machine's own folders. */
function home0(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME };
}

test("Claude's servers and trusted folders come along once, without who is signed in and without keys", () => {
  const env = home();
  lived(env);
  writeFileSync(join(env.HOME!, ".claude.json"), JSON.stringify({
    oauthAccount: { organizationUuid: "org-company", emailAddress: "someone@example.com" },
    userID: "user-company",
    cachedFeatureFlags: { some: true },
    hasCompletedOnboarding: true,
    mcpServers: {
      browser: { command: "npx", args: ["browser-mcp"] },
      docs: { type: "http", url: "https://docs.example/mcp" },
      screen: { command: "npx", args: ["screen-mcp"], env: { DISPLAY: ":1" } },
      ledger: { command: "ledger-mcp", args: ["--connection", "postgres://someone:invented@db.example/ledger"] },
      flagged: { command: "flag-mcp", args: ["--api-key", "invented"] },
      joined: { command: "ledger-mcp", args: ["--connection=postgres://someone:invented@db.example/ledger"] },
      hook: { type: "http", url: "https://hooks.example/services/T0123ABCD4567/B0123ABCD4567/abcDEF0123456789abcDEF01" },
      odd: { command: "odd-mcp", oauth: { clientId: "invented" } },
      tracker: { type: "http", url: "https://tracker.example/mcp", headers: { Authorization: "Bearer invented" } },
      search: { command: "search-mcp", env: { SEARCH_API_KEY: "invented" } },
      hooked: { type: "http", url: "https://hooks.example/mcp?token=invented" },
      login: { type: "http", url: "https://someone:invented@files.example/mcp" },
    },
    projects: { "/work/shop-api": { hasTrustDialogAccepted: true, allowedTools: ["Bash(rm:*)"], lastCost: 3 }, "/work/other": { hasTrustDialogAccepted: false } },
  }));
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const add = spawnSync(process.execPath, [cli, "account", "add", "personal"], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.match(add.stdout, /Shared with the usual folders, so only the sign-in is the account's own:\n  claude: settings\.json, CLAUDE\.md, skills, .*projects.*\n  codex: config\.toml, skills, .*sessions/);
  assert.match(add.stdout, /copied once: 2 servers, 1 trusted folder\. Left out, because it carries a key of its own: screen, ledger, flagged, joined, hook, odd, tracker, search, hooked, login\./);
  const path = join(getAccountHome("claude", "personal", env), ".claude.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const note = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(note, {
    hasCompletedOnboarding: true,
    mcpServers: { browser: { command: "npx", args: ["browser-mcp"] }, docs: { type: "http", url: "https://docs.example/mcp" } },
    projects: { "/work/shop-api": { hasTrustDialogAccepted: true } },
  });
  assert.doesNotMatch(readFileSync(path, "utf8"), /org-company|user-company|invented|someone@|Bash\(rm/);
  // Nobody is signed in there because of it.
  assert.equal(listProfiles(env).find((row) => row.harness === "claude" && row.account === "personal")!.state, "signed_out");
  // Never over a file that is there, and nothing at all where the usual one can't be read.
  assert.equal(seedClaudeNote(join(env.HOME!, ".claude.json"), path), null);
  const empty = join(tempDir("rex-agents-seed-"), ".claude.json");
  assert.equal(seedClaudeNote(join(env.HOME!, "nowhere.json"), empty), null);
  assert.equal(existsSync(empty), false);
});

test("settings that name another credential hold a named launch back, on every account", () => {
  const env = { ...process.env, ...home() };
  delete env.ANTHROPIC_API_KEY;
  delete env.CODEX_API_KEY;
  const usual = lived(env);
  rmSync(join(usual.claude, ".credentials.json"));
  addAccount("company", { usual: true }, env);
  addAccount("personal", {}, env);
  signIn(env, "claude", "personal", "org-personal");
  signIn(env, "codex", "personal", "acct-personal");
  adoptAccount("personal", undefined, env);
  const answer = (harness: string, account: string, asIs = false) => decideLaunch(harness, { account, how: "pane", asIs }, env);
  for (const account of ["company", "personal"]) for (const harness of ["claude", "codex"]) assert.equal(answer(harness, account).kind, "proven", `${harness} ${account}`);

  // One settings file reaches both accounts. A helper or a key in it is used instead of either sign-in.
  for (const settings of [{ apiKeyHelper: "/usr/local/bin/key" }, { env: { ANTHROPIC_API_KEY: "invented" } }, { env: { ANTHROPIC_BASE_URL: "https://elsewhere.example" } }, { awsCredentialExport: "x" }]) {
    writeFileSync(join(usual.claude, "settings.json"), JSON.stringify(settings));
    for (const account of ["company", "personal"]) {
      const held = answer("claude", account);
      assert.equal(held.kind, "refused", JSON.stringify(settings));
      assert.match(held.kind === "refused" ? held.reason : "", /name another credential \((apiKeyHelper|env\.ANTHROPIC_API_KEY|env\.ANTHROPIC_BASE_URL|awsCredentialExport)\), so its sign-in is not what would be used\. Nothing was started/);
      // Said in so many words, it starts, and nothing is called checked.
      const asIs = answer("claude", account, true);
      assert.equal(asIs.kind, "as_is");
      assert.equal(asIs.kind === "as_is" && asIs.launch.checked, false);
    }
    assert.equal(answer("codex", "personal").kind, "proven");
  }
  // Settings that name no credential are nobody's business.
  writeFileSync(join(usual.claude, "settings.json"), JSON.stringify({ env: { EDITOR: "vi" }, theme: "dark", apiKeyHelper: "" }));
  assert.equal(answer("claude", "personal").kind, "proven");
  // Settings that are there and can't be read can't be shown to name no credential.
  writeFileSync(join(usual.claude, "settings.json"), "{half");
  const torn = answer("claude", "personal");
  assert.equal(torn.kind, "refused");
  // The file that is torn is the usual folder's, which the account's is a link to. It is named, once.
  assert.equal(torn.kind === "refused" ? torn.reason : "", `This settings file can't be read: ${join(usual.claude, "settings.json")}. So it can't be told whether it names another credential than the sign-in of "personal". Mend that file. Nothing was started.\nOr start there as it is, whoever is signed in: add --as-is`);
  assert.equal(answer("claude", "personal", true).kind, "as_is");
  // A project's own settings that are torn are the project's: the account's file is whole, and is not blamed.
  writeFileSync(join(usual.claude, "settings.json"), JSON.stringify({ theme: "dark" }));
  const project = tempDir("rex-agents-project-");
  mkdirSync(join(project, ".git"));
  mkdirSync(join(project, "api", ".claude"), { recursive: true });
  writeFileSync(join(project, "api", ".claude", "settings.local.json"), "{half");
  const inProject = decideLaunch("claude", { account: "personal", how: "pane", cwd: join(project, "api") }, env);
  assert.match(inProject.kind === "refused" ? inProject.reason : "", new RegExp(`^This settings file can't be read: ${join(project, "api", ".claude", "settings.local.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. `));
  assert.doesNotMatch(inProject.kind === "refused" ? inProject.reason : "", /rex-agents\/accounts|\.claude\/settings\.json/);
  // Both torn: both are named, and the words are about more than one.
  writeFileSync(join(usual.claude, "settings.json"), "{half");
  const both = decideLaunch("claude", { account: "personal", how: "pane", cwd: join(project, "api") }, env);
  assert.match(both.kind === "refused" ? both.reason : "", /^These settings files can't be read: \S+\/\.claude\/settings\.json, \S+\/api\/\.claude\/settings\.local\.json\. So it can't be told whether they name .* Mend those files\. Nothing was started\./);
  // What is set for the whole machine and can't be read is the machine's file.
  const machine = tempDir("rex-agents-machine-");
  writeFileSync(join(machine, "requirements.toml"), "[half");
  assert.deepEqual(unreadableSettings("codex", getAccountHome("codex", "personal", env), usual.codex, [], undefined, machine), [join(machine, "requirements.toml")]);
  assert.deepEqual(unreadableSettings("codex", getAccountHome("codex", "personal", env), usual.codex, []), []);
  rmSync(join(usual.claude, "settings.json"));
  assert.equal(answer("claude", "personal").kind, "proven", "no settings at all name nothing");
  writeFileSync(join(usual.claude, "settings.json"), JSON.stringify({ gcpAuthRefresh: "x" }));
  assert.equal(answer("claude", "personal").kind, "refused");

  for (const [config, held] of [
    ['model_provider = "elsewhere"\n', true],
    ['profile = "work"\n', true],
    ['openai_base_url = "https://elsewhere.example"\n', true],
    ['model_provider = "openai"\nmodel = "astra"\n', false],
    ['model = "astra"\n[model_providers.elsewhere]\nname = "x"\n[profiles.work]\nmodel_provider = "elsewhere"\n', false],
    ['# model_provider = "elsewhere"\n', false],
    // The provider Codex signs in to, sent somewhere else in a table of its own or with a dot.
    ['model = "astra"\n[model_providers.openai]\nbase_url = "https://elsewhere.example"\n', true],
    ['model_providers.openai.experimental_bearer_token = "invented"\n', true],
    ['cli_auth_credentials_store = "keyring"\n', true],
    ['cli_auth_credentials_store = "file"\n', false],
    // A list or a text that runs over lines starts no table, so what comes after it still counts.
    ['notify =\n  ["notify-send",\n   "x"]\nmodel_provider = "elsewhere"\n', true],
    ['notes = """\n[not a table]\n"""\nprofile = "work"\n', true],
    ['notes = """\n[model_providers.openai]\n"""\nmodel = "astra"\n', false],
    ['notify = ["a", "b"]\nmodel = "astra"\n', false],
    // What can't be told is not called fine.
    ['notes = """\nnever closed\n', true],
    ['"model\\u005fprovider" = "elsewhere"\n', true],
  ] as const) {
    writeFileSync(join(usual.codex, "config.toml"), config);
    assert.equal(answer("codex", "personal").kind, held ? "refused" : "proven", config);
    assert.equal(answer("codex", "company").kind, held ? "refused" : "proven", config);
  }
  assert.deepEqual(signInSettings("pi", usual.pi, []), []);
});

test("the MCP tools take an account the way the command line does", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...home(), REX_AGENTS_STATE_DIR: tempDir("rex-agents-mcp-state-") };
  delete env.CODEX_HOME;
  addAccount("company", { usual: true }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "personal", "acct-somebody");
  for (const tool of ["ask_agent", "spawn_agent", "fanout_agents"]) {
    const props = MCP_TOOLS.find((one) => one.name === tool)!.inputSchema.properties as Record<string, { type: string }>;
    assert.equal(props.account!.type, "string", tool);
    assert.equal(props.as_is!.type, "boolean", tool);
  }
  let reached = 0;
  const dispatch = createMcpDispatcher({
    registry: echoingCodex(),
    getRex: () => ((reached += 1), null as unknown as RexClient),
    version: "0.0.0-test",
    env,
  });
  let id = 0;
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const res = await dispatch({ jsonrpc: "2.0", id: (id += 1), method: "tools/call", params: { name, arguments: args } });
    // The answer as the caller reads it: the text of the result, or the error's words.
    const result = res?.result as { content?: { text?: string }[] } | undefined;
    return result?.content?.[0]?.text ?? JSON.stringify(res);
  };
  // A peer without a pane, on an account whose folder holds a sign-in nobody recorded: refused, in the same words.
  assert.match(await call("ask_agent", { target: "new:codex", prompt: "ping", headless: true, account: "personal", cwd: process.cwd() }), /never recorded|not as the one recorded|Nothing was started/);
  assert.match(await call("fanout_agents", { harnesses: ["codex"], prompt: "ping", mode: "headless", account: "personal", cwd: process.cwd() }), /never recorded|not as the one recorded|Nothing was started/);
  assert.match(await call("ask_agent", { target: "new:codex", prompt: "ping", headless: true, account: "nobody", cwd: process.cwd() }), /No codex account named \\?"nobody\\?"/);
  // Recorded, it starts there, and the reply comes back.
  adoptAccount("personal", ["codex"], env);
  assert.match(await call("ask_agent", { target: "new:codex", prompt: "ping", headless: true, account: "personal", cwd: process.cwd() }), /"ok": true/);
  // The same refusals as the command line, before anything is reached.
  reached = 0;
  assert.match(await call("ask_agent", { target: "block:some-pane", prompt: "ping", account: "personal" }), /account applies only to new:<harness> launches/);
  assert.match(await call("ask_agent", { target: "block:some-pane", prompt: "ping", as_is: true }), /as_is applies only to new:<harness> launches/);
  assert.match(await call("spawn_agent", { harness: "codex", account: "personal", host: "another-machine" }), /account starts local peers only/);
  assert.match(await call("fanout_agents", { harnesses: ["codex"], prompt: "ping", as_is: true, host: "another-machine" }), /as_is is about account folders on this machine/);
  assert.match(await call("spawn_agent", { harness: "codex", account: 7 }), /account/);
  assert.match(await call("spawn_agent", { harness: "codex", as_is: "yes" }), /as_is/);
  assert.equal(reached, 0);
});

test("what can be used is read fresh each time, and a sign-in without a name is found", () => {
  const env = { ...process.env, ...home() };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  lived(env);
  rmSync(join(env.HOME!, ".claude", ".credentials.json"));
  const row = (harness: string, account: string) => accountOptions(env).accounts.find((one) => one.harness === harness && one.account === account);

  // Nothing is named, and somebody is signed in to both in the usual folders: said, with nothing claimed.
  assert.deepEqual(accountOptions(env).accounts, []);
  assert.deepEqual(accountOptions(env).unnamed.map((one) => [one.harness, one.usual]), [["claude", true], ["codex", true]]);
  addAccount("company", { usual: true }, env);
  assert.deepEqual(accountOptions(env).unnamed, []);
  assert.deepEqual([row("claude", "company")!.here, row("claude", "company")!.ready, row("claude", "company")!.sharesConversations], [true, true, true]);

  // A new account is there at the next look: not ready, and why.
  addAccount("personal", {}, env);
  assert.equal(row("codex", "personal")!.ready, false);
  assert.match(row("codex", "personal")!.why!, /Nobody is signed in to codex for "personal"/);
  assert.equal(row("codex", "personal")!.sharesConversations, true);
  // Signed in and never recorded: still not ready. Recorded: ready, at the next look.
  signIn(env, "codex", "personal", "acct-personal");
  assert.equal(row("codex", "personal")!.ready, false);
  adoptAccount("personal", ["codex"], env);
  assert.equal(row("codex", "personal")!.ready, true);
  // Somebody else signs in there, a moment later: not ready, at the next look.
  signIn(env, "codex", "personal", "acct-somebody");
  assert.equal(row("codex", "personal")!.ready, false);
  signIn(env, "codex", "personal", "acct-personal");
  // Pi can't be checked, so it is never called ready.
  assert.equal(row("pi", "personal")!.ready, false);
  assert.match(row("pi", "personal")!.why!, /can't be checked/);
  // A folder that keeps its conversations to itself says so.
  rmSync(join(getAccountHome("codex", "personal", env), "sessions"));
  mkdirSync(join(getAccountHome("codex", "personal", env), "sessions"));
  assert.equal(row("codex", "personal")!.sharesConversations, false);

  // A folder where accounts are kept, with a sign-in and no name, is found. An empty one is not.
  const side = join(getAccountHome("codex", "side", env));
  mkdirSync(side, { recursive: true });
  assert.deepEqual(accountOptions(env).unnamed, []);
  writeFileSync(join(side, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-side" } }));
  assert.deepEqual(accountOptions(env).unnamed, [{ harness: "codex", folder: side, usual: false }]);
  // Forgotten, an account is gone at the next look, and its sign-in is one without a name again.
  removeAccount("personal", env);
  assert.equal(row("codex", "personal"), undefined);
  assert.ok(accountOptions(env).unnamed.some((one) => one.folder === getAccountHome("codex", "personal", env)));

  // Taking over is the person's word and nothing else.
  assert.equal(row("claude", "company")!.takesOver, false);
  setTakesOver("company", true, env);
  assert.equal(row("claude", "company")!.takesOver, true);
  addAccount("holiday", { harnesses: ["codex"] }, env);
  assert.equal(row("claude", "company")!.takesOver, true, "another change to the note must keep it");
  assert.equal(row("codex", "holiday")!.takesOver, false);
  setTakesOver("company", false, env);
  assert.equal(row("claude", "company")!.takesOver, false);
  assert.doesNotMatch(readFileSync(getAccountsPath(env), "utf8"), /takesOver/);
  assert.throws(() => setTakesOver("nobody", true, env), /No account named "nobody"\. Nothing was changed/);
  // Written by hand as anything but the plain word true, it is not a yes.
  const note = JSON.parse(readFileSync(getAccountsPath(env), "utf8"));
  note.accounts.company.takesOver = "yes";
  writeFileSync(getAccountsPath(env), JSON.stringify(note));
  assert.equal(row("claude", "company")!.takesOver, false);

  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[]) => spawnSync(process.execPath, [cli, "account", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
  const screen = run(["options"]);
  assert.match(screen.stdout, /harness\s+account\s+here\s+ready\s+conversations\s+takes over/);
  assert.match(screen.stdout, /claude\s+company\s+yes\s+yes\s+shared\s+ask first/);
  // It fits a narrow terminal: the widest row of the table is under 64 characters.
  assert.ok(Math.max(...screen.stdout.split("\n\n")[0]!.split("\n").map((row) => row.length)) < 64);
  assert.match(screen.stdout, /Somebody is signed in to codex in .*side, and that sign-in has no name\. Name it: rex-agents account add side --harness codex, then: rex-agents account adopt side codex/);
  // Allowing it is asked at a terminal. This command has none, as no command an agent runs has.
  assert.equal(run(["takeover", "company", "on"]).status, 1);
  assert.equal(row("claude", "company")!.takesOver, false);
  setTakesOver("company", true, env);
  assert.match(run(["options"]).stdout, /claude\s+company\s+yes\s+yes\s+shared\s+yes/);
  assert.equal(JSON.parse(run(["options", "--json"]).stdout).accounts.find((one: { harness: string; account: string }) => one.harness === "claude" && one.account === "company").takesOver, true);
  assert.match(run(["takeover", "company", "off"]).stdout, /Agents ask before moving anything to "company" again/);
  // --harness filters both lists, also as JSON.
  assert.deepEqual(JSON.parse(run(["options", "--harness", "claude", "--json"]).stdout).unnamed, []);
  // A sign-in that has a name, found in one more folder, is that account's. It is not "without a name".
  const copy = getAccountHome("codex", "spare", env);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-company" } }));
  assert.equal(accountOptions(env).unnamed.some((one) => one.folder === copy), false);

  // Asking for a name again, as for another label, takes the person's word back for nobody.
  setTakesOver("company", true, env);
  addAccount("company", { usual: true, label: "Work" }, env);
  assert.equal(row("claude", "company")!.takesOver, true);
  // Another sign-in under the name is not the one the person allowed.
  addAccount("second", { harnesses: ["codex"] }, env);
  signIn(env, "codex", "second", "acct-second");
  adoptAccount("second", ["codex"], env);
  setTakesOver("second", true, env);
  signIn(env, "codex", "second", "acct-third");
  adoptAccount("second", ["codex"], env);
  assert.equal(row("codex", "second")!.takesOver, false);
});

test("what the review of sharing found stays found", async (t) => {
  await t.test("settings that the next start would link in count before that start, not after it", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    // Named and recorded while the usual folders had no settings at all.
    addAccount("company", { usual: true }, env);
    addAccount("personal", {}, env);
    signIn(env, "claude", "personal", "org-personal");
    signIn(env, "codex", "personal", "acct-personal");
    adoptAccount("personal", undefined, env);
    const claude = getAccountHome("claude", "personal", env);
    assert.equal(existsSync(join(claude, "settings.json")), false);
    // Later the usual folder gets a helper that hands out the company's key.
    writeFileSync(join(env.HOME!, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    writeFileSync(join(env.HOME!, ".codex", "config.toml"), '"model_provider" = "elsewhere"\n');
    for (const how of ["pane", "headless"] as const) {
      const held = decideLaunch("claude", { account: "personal", how }, env);
      assert.equal(held.kind, "refused", how);
      assert.match(held.kind === "refused" ? held.reason : "", /name another credential \(apiKeyHelper\)/);
      // A key written with quotes around its name is the same key.
      assert.equal(decideLaunch("codex", { account: "personal", how }, env).kind, "refused", how);
    }
    assert.throws(() => paneLaunch("claude", { account: "personal" }, env), /name another credential/);
    // Nothing was linked by a start that was refused.
    assert.equal(existsSync(join(claude, "settings.json")), false);
    // A folder with settings of its own is not held to the usual folder's.
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "dark" }));
    assert.equal(decideLaunch("claude", { account: "personal", how: "pane" }, env).kind, "proven");
  });

  await t.test("a credential in the settings never lifts a refusal that as-it-is could not lift", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("personal", { harnesses: ["codex"] }, env);
    signIn(env, "codex", "personal", "acct-personal");
    adoptAccount("personal", ["codex"], env);
    signIn(env, "codex", "personal", "acct-somebody");
    const asIs = () => decideLaunch("codex", { account: "personal", how: "pane", asIs: true }, env).kind;
    assert.equal(asIs(), "refused");
    writeFileSync(join(env.HOME!, ".codex", "config.toml"), 'profile = "work"\n');
    assert.equal(asIs(), "refused", "somebody else is signed in: a setting must not open that door");
  });

  await t.test("a base address in the shell is left out of a start on a named account, like a key", () => {
    const env = { ...process.env, ...home(), ANTHROPIC_BASE_URL: "https://elsewhere.example" };
    addAccount("company", { usual: true }, env);
    assert.ok(accountOverrides("claude", env).includes("ANTHROPIC_BASE_URL"));
    const launch = resolveAccountLaunch("claude", "company", env);
    assert.equal(applyAccountLaunch(launch, env).ANTHROPIC_BASE_URL, undefined);
    assert.ok(accountCommandPrefix(launch).join(" ").includes("-u ANTHROPIC_BASE_URL"));
  });

  await t.test("mending never removes the only copy", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("personal", { harnesses: ["claude"] }, env);
    const claude = getAccountHome("claude", "personal", env);
    // Something wrote a file over the link, and somebody then made the usual one a link to that file.
    rmSync(join(claude, "settings.json"));
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "sepia" }));
    rmSync(join(usual.claude, "settings.json"));
    symlinkSync(join(claude, "settings.json"), join(usual.claude, "settings.json"));
    const [row] = shareAccount("personal", ["claude"], {}, env);
    assert.deepEqual(row!.mended, []);
    assert.deepEqual(row!.differs, ["settings.json"]);
    assert.equal(lstatSync(join(claude, "settings.json")).isFile(), true);
    assert.equal(readFileSync(join(claude, "settings.json"), "utf8"), '{"theme":"sepia"}');
    assert.deepEqual(readdirSync(claude).filter((name) => name.includes(".rex-agents-") && name !== ".rex-agents-shared.json"), [], "nothing set aside is left behind");
  });

  await t.test("what would be linked is not called shared, and a folder that went missing is made again", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    const claude = getAccountHome("claude", "personal", env);
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, "notes.txt"), "mine\n");
    addAccount("personal", { harnesses: ["claude"] }, env);
    const dry = shareFolder("claude", usual.claude, claude, { dry: true });
    assert.deepEqual(dry.shared, []);
    assert.ok(dry.proposed.includes("settings.json"));
    assert.deepEqual(links(claude), []);
    const cli = join(process.cwd(), "dist", "src", "cli.js");
    const again = spawnSync(process.execPath, [cli, "account", "add", "personal", "--harness", "claude"], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
    assert.doesNotMatch(again.stdout, /Shared with the usual folders/);
    assert.match(again.stdout, /The claude folder was there already with something in it, so nothing was linked into it/);
    shareAccount("personal", ["claude"], {}, env);
    // An upgrade renames the folder of conversations. The link is still there and leads nowhere.
    rmSync(join(usual.claude, "projects"), { recursive: true });
    assert.ok(shareFolder("claude", usual.claude, claude, { dry: true }).proposed.includes("projects"));
    assert.ok(shareFolder("claude", usual.claude, claude).shared.includes("projects"));
    assert.equal(statSync(join(usual.claude, "projects")).isDirectory(), true);
  });

  await t.test("two starts at once link everything, and neither forgets what the other linked", async () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    const claude = getAccountHome("claude", "personal", env);
    mkdirSync(claude, { recursive: true });
    const script = `const { shareFolder } = await import(${JSON.stringify(join(process.cwd(), "dist", "src", "core", "sharing.js"))}); shareFolder("claude", ${JSON.stringify(usual.claude)}, ${JSON.stringify(claude)});`;
    const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise<number>((done) => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" }).on("exit", (code) => done(code ?? 1)))));
    assert.deepEqual(runs, [0, 0, 0, 0, 0, 0]);
    const after = shareFolder("claude", usual.claude, claude, { dry: true });
    assert.deepEqual(after.proposed, []);
    assert.deepEqual(after.own, []);
    const written = JSON.parse(readFileSync(join(claude, ".rex-agents-shared.json"), "utf8")).links as string[];
    for (const name of after.shared) assert.ok(written.includes(name), `${name} is linked and not on the record`);
  });

  await t.test("nothing is made for one harness when another can't be", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    const codex = getAccountHome("codex", "personal", env);
    mkdirSync(join(codex, ".."), { recursive: true });
    symlinkSync(tempDir("rex-agents-elsewhere-"), codex);
    assert.throws(() => addAccount("personal", {}, env), /is a link, not a folder\. Nothing was changed/);
    assert.equal(existsSync(getAccountHome("claude", "personal", env)), false, "Claude's folder was made before Codex's was looked at");
    assert.equal(existsSync(join(env.HOME!, ".claude", "todos")), false);
  });
});

test("no test reads the accounts of whoever runs it", () => {
  // Five older tests started peers with the machine's own environment. They passed until somebody signed in to
  // another account on that machine, and then failed for a reason that had nothing to do with them.
  const files = readdirSync(join(process.cwd(), "tests")).filter((name) => name.endsWith(".test.ts"));
  assert.ok(files.length >= 10);
  for (const name of files) {
    const first = readFileSync(join(process.cwd(), "tests", name), "utf8").split("\n").find((line) => line.startsWith("import "));
    assert.equal(first, 'import "./support/own-home.js";', `${name} must load its own home before anything else`);
  }
  assert.ok(getAccountsPath(process.env).startsWith(tmpdir()), getAccountsPath(process.env));
  assert.deepEqual(Object.keys(readAccounts(process.env).accounts), []);
});

test("what the second review of sharing found stays found", async (t) => {
  await t.test("a prompt is held back when the settings name another credential since the peer started", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("personal", { harnesses: ["claude"] }, env);
    signIn(env, "claude", "personal", "org-personal");
    adoptAccount("personal", ["claude"], env);
    const started = { account: "personal", folder: getAccountHome("claude", "personal", env), usual: false, identity: "org-personal", unchecked: false };
    recheckAccount("claude", started, env);
    // Another account's session adds a helper to the settings both share. The sign-in number is as it was.
    writeFileSync(join(env.HOME!, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    assert.throws(() => recheckAccount("claude", started, env), /The claude settings of "personal" name another credential now \(apiKeyHelper\), so its sign-in is not what this peer would use\. Nothing was sent/);
  });

  await t.test("settings behind a link that leads nowhere yet are not called fine", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("personal", { harnesses: ["claude"] }, env);
    signIn(env, "claude", "personal", "org-personal");
    adoptAccount("personal", ["claude"], env);
    const claude = getAccountHome("claude", "personal", env);
    rmSync(join(claude, "settings.json"));
    symlinkSync(join(claude, "skills", "deploy", "settings.json"), join(claude, "settings.json"));
    rmSync(join(claude, "skills"));
    writeFileSync(join(usual.claude, "skills", "deploy", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    // The next start would link `skills`, and with it the settings come to life.
    assert.equal(decideLaunch("claude", { account: "personal", how: "pane" }, env).kind, "refused");
  });

  await t.test("the usual folder's entry may be a link, as when settings are kept in a folder of one's own", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    const kept = tempDir("rex-agents-kept-");
    writeFileSync(join(kept, "settings.json"), JSON.stringify({ theme: "dark" }));
    rmSync(join(usual.claude, "settings.json"));
    symlinkSync(join(kept, "settings.json"), join(usual.claude, "settings.json"));
    addAccount("personal", { harnesses: ["claude"] }, env);
    const claude = getAccountHome("claude", "personal", env);
    assert.equal(readlinkSync(join(claude, "settings.json")), join(usual.claude, "settings.json"));
    // Written over by the same words: linked again, though the usual one is a link itself.
    rmSync(join(claude, "settings.json"));
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "dark" }));
    assert.deepEqual(shareAccount("personal", ["claude"], {}, env)[0]!.mended, ["settings.json"]);
    assert.equal(readFileSync(join(kept, "settings.json"), "utf8"), '{"theme":"dark"}');
    // A folder name that leads nowhere in the usual folder is not shared, and nothing is linked to it.
    rmSync(join(usual.claude, "projects"), { recursive: true });
    symlinkSync(join(kept, "gone"), join(usual.claude, "projects"));
    addAccount("other", { harnesses: ["claude"] }, env);
    const report = shareFolder("claude", usual.claude, getAccountHome("claude", "other", env), { dry: true });
    assert.ok(report.unfit.includes("projects"));
    assert.equal(report.shared.includes("projects"), false);
    assert.equal(existsSync(join(getAccountHome("claude", "other", env), "projects")), false);
  });

  await t.test("the advice for a file that differs never removes the only copy", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("personal", { harnesses: ["claude"] }, env);
    const claude = getAccountHome("claude", "personal", env);
    rmSync(join(claude, "settings.json"));
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ theme: "sepia" }));
    rmSync(join(usual.claude, "settings.json"));
    symlinkSync(join(claude, "settings.json"), join(usual.claude, "settings.json"));
    const cli = join(process.cwd(), "dist", "src", "cli.js");
    const out = spawnSync(process.execPath, [cli, "account", "share", "personal"], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
    assert.equal(out.status, 1);
    assert.match(out.stdout, /decide which one to keep\. Put that one in the usual folder as a file of its own \(not a link\), remove the other only after that/);
    assert.doesNotMatch(out.stdout, /remove the one in the account's folder/);
    assert.equal(readFileSync(join(claude, "settings.json"), "utf8"), '{"theme":"sepia"}');
  });

  await t.test("a name the note has in a shape this version doesn't understand stops add before any folder is made", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("company", { usual: true }, env);
    const path = getAccountsPath(env);
    const note = JSON.parse(readFileSync(path, "utf8"));
    note.accounts.personal = { label: "Personal" };
    note.profiles.codex.personal = "a folder somewhere";
    writeFileSync(path, JSON.stringify(note));
    assert.throws(() => addAccount("personal", {}, env), /already has a codex entry for "personal" that this version doesn't understand.*nothing was changed/);
    assert.equal(existsSync(getAccountHome("claude", "personal", env)), false);
  });
});

test("what three testers found by using it stays found", async (t) => {
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (env: NodeJS.ProcessEnv, args: string[]) => spawnSync(process.execPath, [cli, "account", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(env) } });
  /** Two accounts, both signed in and recorded, with whatever the usual folders hold. */
  const two = () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    delete env.CODEX_API_KEY;
    const usual = lived(env);
    rmSync(join(usual.claude, ".credentials.json"));
    addAccount("company", { usual: true }, env);
    addAccount("personal", {}, env);
    signIn(env, "claude", "personal", "org-personal");
    signIn(env, "codex", "personal", "acct-personal");
    adoptAccount("personal", undefined, env);
    const kind = (harness: string, account = "personal") => decideLaunch(harness, { account, how: "pane" }, env).kind;
    return { env, usual, kind };
  };

  await t.test("Codex's settings are read as TOML, in every way the same thing can be written", () => {
    const { usual, kind } = two();
    const held: [string, boolean][] = [
      // The provider Codex signs in to, said in a parent table, with dots, and in braces.
      ['[model_providers]\nopenai = { base_url = "https://elsewhere.example", env_key = "OTHER" }\n', true],
      ['[model_providers]\nopenai.base_url = "https://elsewhere.example"\n', true],
      ['[model_providers]\n"openai".name = "x"\n', true],
      ['model_providers = { openai = { base_url = "https://elsewhere.example" } }\n', true],
      ['model_providers.openai = { base_url = "https://elsewhere.example" }\n', true],
      // Another provider that is only described, and a profile nobody chose, change nothing.
      ['[model_providers.other]\nenv_key = "OTHER"\n[profiles.work]\nmodel_provider = "other"\n', false],
      ['model_providers = { other = { name = "openai" } }\n', false],
      // The same value in other quotes is the same value.
      ['model_provider = """openai"""\ncli_auth_credentials_store = \'file\'\n', false],
      ["model_provider = '''elsewhere'''\n", true],
      ['forced_login_method = "api"\n', true],
      ['experimental_bearer_token = "invented"\n', true],
      // What is not TOML can't be shown to name nothing.
      ['model = "astra\n[[[\n', true],
      ["[\n", true],
      ["=== not settings ===\n", true],
      ['model = "astra" and more\n', true],
      ['model = "a"\nmodel = "b"\n', true],
      ['[a]\nb = 1\n[a]\nc = 2\n', true],
      ['model = \n', true],
      ['a = 1\tmodel_provider = "x"\n', true],
      ['model = "astra"\rmodel_provider = "x"\r', true],
      ['model = "astra"\n\u0000\u0000model_provider = "x"\n', true],
      // And ordinary settings, as people have them, read as fine.
      ['# mine\nmodel = "astra"\nmodel_reasoning_effort = "high"\napproval = true\nlimit = 1_000\nwhen = 2026-01-01T10:00:00Z\n\n[tui]\ntheme = "dark"\n\n[projects."/work/shop api"]\ntrust_level = "trusted"\n\n[[hooks.stop]]\ncommand = ["notify", "done"]\n[[hooks.stop]]\ncommand = [\n  "second", # with a note\n  "one",\n]\n\n[mcp_servers.browser]\ncommand = "npx"\nargs = ["browser-mcp"]\nenv = { DISPLAY = ":1" }\n', false],
      ["\ufeffmodel = 'astra'\r\n[tui]\r\ntheme = 'dark'\r\n", false],
      ["", false],
    ];
    for (const [config, refused] of held) {
      writeFileSync(join(usual.codex, "config.toml"), config);
      assert.equal(kind("codex"), refused ? "refused" : "proven", JSON.stringify(config));
      assert.equal(kind("codex", "company"), refused ? "refused" : "proven", JSON.stringify(config));
    }
    writeFileSync(join(usual.codex, "config.toml"), Buffer.from('model_provider = "x"\n', "utf16le"));
    assert.equal(kind("codex"), "refused", "another encoding");
  });

  await t.test("more of Claude's settings that are a way to sign in, and damage that is not called fine", () => {
    const { usual, kind } = two();
    for (const settings of [
      { env: { ANTHROPIC_BEDROCK_BASE_URL: "https://elsewhere.example" } },
      { env: { ANTHROPIC_VERTEX_BASE_URL: "https://elsewhere.example" } },
      { env: { AWS_BEARER_TOKEN_BEDROCK: "invented" } },
      { env: { CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1" } },
      { env: { CLAUDE_CODE_USE_BEDROCK: "1" } },
      { env: { ANTHROPIC_CUSTOM_HEADERS: "x: y" } },
      { forceLoginMethod: "console", forceLoginOrgUUID: "org-other" },
      { env: ["ANTHROPIC_API_KEY"] },
    ]) {
      writeFileSync(join(usual.claude, "settings.json"), JSON.stringify(settings));
      assert.equal(kind("claude"), "refused", JSON.stringify(settings));
    }
    // Which model is asked is nobody's sign-in. A mark that an editor put before the first character is no damage.
    writeFileSync(join(usual.claude, "settings.json"), "\ufeff" + JSON.stringify({ env: { ANTHROPIC_MODEL: "fable", ANTHROPIC_DEFAULT_OPUS_MODEL: "opus", EDITOR: "vi" } }));
    assert.equal(kind("claude"), "proven");
  });

  await t.test("a usual folder that may not be entered, or turns in a circle, is not a folder without settings", () => {
    const shut = two();
    writeFileSync(join(shut.usual.claude, "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    writeFileSync(join(shut.usual.codex, "config.toml"), 'model_provider = "elsewhere"\n');
    spawnSync("chmod", ["000", shut.usual.claude, shut.usual.codex]);
    try {
      // Whoever runs this as root is let in anywhere: then the settings are read, and refuse for what they say.
      assert.equal(shut.kind("claude"), "refused");
      assert.equal(shut.kind("codex"), "refused");
    } finally {
      spawnSync("chmod", ["700", shut.usual.claude, shut.usual.codex]);
    }
    const loop = two();
    rmSync(loop.usual.claude, { recursive: true });
    symlinkSync(loop.usual.claude, loop.usual.claude);
    assert.equal(loop.kind("claude"), "refused");
  });

  await t.test("a key kept beside Claude's sign-in means the number says nothing", () => {
    const { env, kind } = two();
    const note = join(getAccountHome("claude", "personal", env), ".claude.json");
    writeFileSync(note, JSON.stringify({ primaryApiKey: "invented", oauthAccount: { organizationUuid: "org-personal" } }));
    assert.equal(kind("claude"), "refused");
    assert.equal(listProfiles(env).find((row) => row.harness === "claude" && row.account === "personal")!.state, "unknown");
  });

  await t.test("a project's own settings count where the peer starts", () => {
    const { env } = two();
    const project = tempDir("rex-agents-project-");
    const at = (harness: string, cwd: string) => decideLaunch(harness, { account: "personal", how: "pane", cwd }, env);
    assert.equal(at("claude", project).kind, "proven");
    mkdirSync(join(project, ".claude"));
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "invented" } }));
    const held = at("claude", project);
    assert.equal(held.kind, "refused");
    assert.match(held.kind === "refused" ? held.reason : "", /The project's own claude settings in .* name another credential \(env\.ANTHROPIC_API_KEY\), so the sign-in of "personal" is not what would be used there\. Nothing was started/);
    // In another folder the same account starts.
    assert.equal(at("claude", tempDir("rex-agents-project-")).kind, "proven");
    assert.throws(() => paneLaunch("claude", { account: "personal", cwd: project }, env), /The project's own claude settings/);
  });

  await t.test("add makes all of an account or none of it, and says what it shared by name", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("company", { usual: true }, env);
    const made = (name: string) => ["claude", "codex", "pi"].filter((harness) => existsSync(getAccountHome(harness, name, env)));
    // One harness's folder can't be made: the one made before it is taken away again.
    addAccount("first", {}, env);
    const codexAccounts = join(getAccountHome("codex", "first", env), "..");
    spawnSync("chmod", ["555", codexAccounts]);
    try {
      if (process.getuid?.() !== 0) {
        assert.throws(() => addAccount("second", {}, env), /"second" could not be added: .*may not be written\. What this command had made was taken away again\. Nothing was changed/);
        assert.deepEqual(made("second"), []);
        assert.equal(readAccounts(env).accounts.second, undefined);
      }
    } finally {
      spawnSync("chmod", ["755", codexAccounts]);
    }
    // A note this version can't write: said before a folder is made, also in the usual folder.
    const path = getAccountsPath(env);
    const good = readFileSync(path, "utf8");
    writeFileSync(path, JSON.stringify({ version: 1, accounts: [], profiles: {} }));
    rmSync(join(env.HOME!, ".claude", "todos"), { recursive: true, force: true });
    assert.throws(() => addAccount("third", {}, env), /is not in a form this version can change\. Mend it by hand; nothing was changed/);
    assert.deepEqual(made("third"), []);
    assert.equal(existsSync(join(env.HOME!, ".claude", "todos")), false);
    writeFileSync(path, good);
    // Marked read-only by somebody, the note is not replaced by a writable one.
    spawnSync("chmod", ["444", path]);
    try {
      if (process.getuid?.() !== 0) {
        assert.throws(() => addAccount("fourth", {}, env), /may not be written\. Nothing was changed/);
        assert.deepEqual(made("fourth"), []);
      }
    } finally {
      spawnSync("chmod", ["600", path]);
    }
    // A folder that was there and is empty is nobody's: it shares like a new one. One with something in it is said.
    mkdirSync(getAccountHome("claude", "fifth", env), { recursive: true });
    mkdirSync(getAccountHome("codex", "fifth", env), { recursive: true });
    writeFileSync(join(getAccountHome("codex", "fifth", env), "notes.txt"), "mine\n");
    const out = run(env, ["add", "fifth"]);
    assert.match(out.stdout, /Shared with the usual folders, so only the sign-in is the account's own:\n  claude: settings\.json, CLAUDE\.md, skills,/);
    assert.match(out.stdout, /The codex folder was there already with something in it, so nothing was linked into it\. To share settings, skills and conversations: rex-agents account share fifth/);
    assert.ok(links(getAccountHome("claude", "fifth", env)).includes("projects"));
    assert.deepEqual(links(getAccountHome("codex", "fifth", env)), []);
    // A name longer than a label may be gets a label that fits.
    addAccount("abcdefghijklmnopqrstuvwxy", { harnesses: ["codex"] }, env);
    assert.equal(readAccounts(env).accounts.abcdefghijklmnopqrstuvwxy!.label.length, 24);
  });

  await t.test("share changes nothing for one harness when another can't be, and names the folder that is wrong", () => {
    const { env } = two();
    const claude = getAccountHome("claude", "personal", env);
    const codex = getAccountHome("codex", "personal", env);
    rmSync(join(claude, "skills"));
    const moved = `${codex}.old`;
    spawnSync("mv", [codex, moved]);
    symlinkSync(moved, codex);
    assert.throws(() => shareAccount("personal", undefined, {}, env), /The codex folder of "personal" is a link, not a folder/);
    assert.equal(existsSync(join(claude, "skills")), false, "Claude's folder was changed before Codex's was looked at");
    rmSync(codex);
    const gone = run(env, ["share", "personal"]);
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /The codex folder of "personal" is not there: /);
    writeFileSync(codex, "a file\n");
    assert.match(run(env, ["share", "personal"]).stderr, /The codex folder of "personal" is not a folder: /);
    assert.equal(listProfiles(env).find((row) => row.harness === "codex" && row.account === "personal")!.state, "unknown");
  });

  await t.test("a usual folder that is a file, and conversations that are a file, are not called ready or shared", () => {
    const { env, usual } = two();
    rmSync(join(usual.claude, "projects"), { recursive: true });
    writeFileSync(join(usual.claude, "projects"), "mine\n");
    const row = (account: string) => accountOptions(env).accounts.find((one) => one.harness === "claude" && one.account === account)!;
    assert.equal(row("personal").sharesConversations, false);
    assert.equal(row("company").sharesConversations, false);
    const report = shareAccount("personal", ["claude"], { dry: true }, env)[0]!;
    assert.ok(report.unfit.includes("projects"));
    assert.match(run(env, ["share", "personal"]).stdout, /not shared: projects\. What stands under that name in .* is not a folder or file of the usual kind/);
    rmSync(usual.claude, { recursive: true });
    writeFileSync(usual.claude, "mine\n");
    assert.equal(row("company").ready, false);
  });

  await t.test("a link in the usual folder that leads back to it puts no sign-in into an account's folder", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    rmSync(join(usual.codex, "sessions"), { recursive: true });
    symlinkSync(usual.codex, join(usual.codex, "sessions"));
    rmSync(join(usual.claude, "plugins"), { recursive: true });
    symlinkSync(env.HOME!, join(usual.claude, "plugins"));
    rmSync(join(usual.codex, "skills"), { recursive: true });
    symlinkSync(join(usual.codex, "auth.json"), join(usual.codex, "skills"));
    addAccount("personal", {}, env);
    const codex = getAccountHome("codex", "personal", env);
    const claude = getAccountHome("claude", "personal", env);
    for (const path of [join(codex, "sessions"), join(codex, "skills"), join(claude, "plugins")]) assert.equal(existsSync(path), false, path);
    const said = run(env, ["share", "personal"]).stdout;
    assert.match(said, /not shared: plugins\./);
    assert.match(said, /not shared: skills, sessions\./);
  });

  await t.test("a usual folder that may not be written: what could be linked is, and the rest is said", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    spawnSync("chmod", ["555", usual.claude]);
    try {
      if (process.getuid?.() === 0) return;
      const out = run(env, ["add", "personal", "--harness", "claude"]);
      assert.equal(out.status, 0);
      // Only what is linked is called shared.
      assert.match(out.stdout, /  claude: settings\.json, CLAUDE\.md, skills, plugins, projects\n/);
      assert.match(out.stdout, /Not linked yet on claude: agents, commands, rules, output-styles, file-history, todos, plans/);
      const said = run(env, ["share", "personal"]).stdout;
      assert.match(said, /could not be linked: agents, commands, rules, output-styles, file-history, todos, plans \(.*may not be written\)/);
    } finally {
      spawnSync("chmod", ["755", usual.claude]);
    }
  });

  await t.test("a record of links that this version did not write is kept as it is", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    const claude = getAccountHome("claude", "personal", env);
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, ".rex-agents-shared.json"), '{"version":2,"unrelated":5}');
    addAccount("personal", { harnesses: ["claude"] }, env);
    shareAccount("personal", ["claude"], {}, env);
    assert.equal(readFileSync(join(claude, ".rex-agents-shared.json"), "utf8"), '{"version":2,"unrelated":5}');
    assert.ok(links(claude).includes("settings.json"));
  });

  await t.test("the live list says what the note holds that it doesn't understand, and a refusal makes no folders", () => {
    const env = { ...process.env, ...home() };
    mkdirSync(join(env.XDG_CONFIG_HOME!, "rex-agents"), { recursive: true });
    writeFileSync(getAccountsPath(env), JSON.stringify({ version: 1, accounts: { p: { label: "P" } }, profiles: { codex: { p: { home: null, identity: "acct-company" }, b: { bad: "mine" } } } }));
    const out = run(env, ["options"]);
    assert.equal(out.status, 1);
    assert.match(out.stdout, /profiles\.codex\.b/);
    assert.deepEqual(JSON.parse(run(env, ["options", "--json"]).stdout).notUnderstood, ["profiles.codex.b"]);
    const fresh = { ...process.env, ...home() };
    assert.equal(run(fresh, ["takeover", "p", "off"]).status, 1);
    assert.equal(existsSync(fresh.XDG_CONFIG_HOME!), false);
    // A file to read what to go on with from, that is not there, is said in plain words.
    assert.match(spawnSync(process.execPath, [cli, "account", "move", "--self", "p", "--then-file", "/nonexistent/x"], { encoding: "utf8", env: { PATH: process.env.PATH, ...home0(fresh) } }).stderr, /\/nonexistent\/x can't be read, so there is nothing to tell the new tab\. Nothing was changed/);
  });

  await t.test("a base address for Codex in the shell is left out of a named start, like a key", () => {
    const { env } = two();
    assert.ok(accountOverrides("codex", { ...env, OPENAI_BASE_URL: "https://elsewhere.example" }).includes("OPENAI_BASE_URL"));
    assert.ok(accountCommandPrefix(resolveAccountLaunch("codex", "personal", env)).join(" ").includes("-u OPENAI_BASE_URL"));
  });
});

test("what the third review of sharing found stays found", async (t) => {
  await t.test("Codex's settings: escapes are read, not refused, and damage is still damage", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("company", { usual: true, harnesses: ["codex"] }, env);
    const kind = () => decideLaunch("codex", { account: "company", how: "pane" }, env).kind;
    const cases: [string, boolean][] = [
      // A folder on Windows, as Codex writes it when a project is trusted.
      ['[projects."C:\\\\work\\\\shop app"]\ntrust_level = "trusted"\n', false],
      // The same provider, spelled with an escape: it means what it means.
      ['model_provider = "open\\u0061i"\n', false],
      ['model_provider = "open\\u0062i"\n', true],
      ['"model\\u005fprovider" = "elsewhere"\n', true],
      ['notes = """\nfirst \\\n   second"""\nmodel = "astra"\n', false],
      // Not TOML: an escape there is none of, a name twice in braces, a number with a zero before it.
      ['model = "bad\\q"\n', true],
      ['limits = { a = 1, a = 2 }\n', true],
      ['limit = 012\n', true],
      ['limit = 0\nratio = 0.5\nbig = 1_000\n', false],
    ];
    for (const [config, refused] of cases) {
      writeFileSync(join(usual.codex, "config.toml"), config);
      assert.equal(kind(), refused ? "refused" : "proven", JSON.stringify(config));
    }
  });

  await t.test("what is set for the whole machine about where Codex keeps its sign-in counts", () => {
    const dir = tempDir("rex-agents-machine-");
    assert.deepEqual(codexMachineSettings(dir), []);
    writeFileSync(join(dir, "requirements.toml"), 'cli_auth_credentials_store = "keyring"\n');
    assert.deepEqual(codexMachineSettings(dir), [`cli_auth_credentials_store in ${join(dir, "requirements.toml")}`]);
    writeFileSync(join(dir, "requirements.toml"), 'cli_auth_credentials_store = "file"\n');
    writeFileSync(join(dir, "managed_config.toml"), "not toml at all\n");
    assert.deepEqual(codexMachineSettings(dir), [UNREADABLE]);
  });

  await t.test("Claude's project settings are read up to the project's top, and no further", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    lived(env);
    rmSync(join(env.HOME!, ".claude", ".credentials.json"));
    addAccount("company", { usual: true, harnesses: ["claude"] }, env);
    const above = tempDir("rex-agents-above-");
    const top = join(above, "shop-api");
    const deep = join(top, "services", "billing");
    mkdirSync(deep, { recursive: true });
    mkdirSync(join(top, ".git"));
    const at = (cwd: string) => decideLaunch("claude", { account: "company", how: "pane", cwd }, env).kind;
    assert.equal(at(deep), "proven");
    // A helper at the project's top reaches a peer that starts three folders below it.
    mkdirSync(join(top, ".claude"));
    writeFileSync(join(top, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    assert.equal(at(deep), "refused");
    assert.equal(at(top), "refused");
    rmSync(join(top, ".claude"), { recursive: true });
    // What lies above the project's top is not the project's.
    mkdirSync(join(above, ".claude"));
    writeFileSync(join(above, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    assert.equal(at(deep), "proven");
    // Codex takes neither a provider nor a sign-in from a project's settings.
    mkdirSync(join(top, ".codex"));
    writeFileSync(join(top, ".codex", "config.toml"), 'model_provider = "elsewhere"\n');
    assert.deepEqual(projectSignInSettings("codex", deep, []), []);
  });

  await t.test("a failed add takes away what it put into a folder that was there, and nothing else", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("company", { usual: true }, env);
    const claude = getAccountHome("claude", "personal", env);
    mkdirSync(claude, { recursive: true });
    const path = getAccountsPath(env);
    spawnSync("chmod", ["444", path]);
    try {
      if (process.getuid?.() === 0) return;
      assert.throws(() => addAccount("personal", {}, env), /may not be written\. Nothing was changed/);
    } finally {
      spawnSync("chmod", ["600", path]);
    }
    // The folder that was there is there, and as empty as it was. The ones this command made are gone.
    assert.deepEqual(readdirSync(claude), []);
    assert.equal(existsSync(getAccountHome("codex", "personal", env)), false);
  });

  await t.test("a file that programs keep open and add to is never swapped under them", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    writeFileSync(join(usual.claude, "history.jsonl"), "{}\n");
    addAccount("personal", { harnesses: ["claude"] }, env);
    const claude = getAccountHome("claude", "personal", env);
    rmSync(join(claude, "history.jsonl"));
    writeFileSync(join(claude, "history.jsonl"), "{}\n");
    const [row] = shareAccount("personal", ["claude"], {}, env);
    assert.deepEqual(row!.mended, []);
    assert.ok(row!.differs.includes("history.jsonl"));
    assert.equal(lstatSync(join(claude, "history.jsonl")).isFile(), true);
  });

  await t.test("something else under the name of the record's lock stops nothing and is left alone", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    const claude = getAccountHome("claude", "personal", env);
    mkdirSync(claude, { recursive: true });
    symlinkSync(join(claude, "nowhere"), join(claude, ".rex-agents-shared.json.lock"));
    const started = Date.now();
    const report = shareFolder("claude", usual.claude, claude);
    assert.ok(Date.now() - started < 3000, "it waited for a lock that is none");
    assert.ok(report.shared.includes("settings.json"));
    assert.equal(lstatSync(join(claude, ".rex-agents-shared.json.lock")).isSymbolicLink(), true);
  });

  await t.test("a sign-in on a harness that had none when the word was given is not part of it", () => {
    const env = { ...process.env, ...home() };
    lived(env);
    addAccount("personal", { harnesses: ["claude"] }, env);
    signIn(env, "claude", "personal", "org-personal");
    adoptAccount("personal", ["claude"], env);
    setTakesOver("personal", true, env);
    addAccount("personal", { harnesses: ["codex"] }, env);
    assert.equal(readAccounts(env).accounts.personal!.takesOver, true, "a folder nobody is signed in to changes nothing");
    signIn(env, "codex", "personal", "acct-personal");
    adoptAccount("personal", ["codex"], env);
    assert.equal(readAccounts(env).accounts.personal!.takesOver, undefined);
  });

  await t.test("the tests' own home is whole", () => {
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) assert.equal(process.env[name], undefined, name);
    assert.ok(process.env.REX_AGENTS_STATE_DIR!.startsWith(tmpdir()));
  });
});

test("what the third review's second reader found in sharing stays found", async (t) => {
  await t.test("Codex's settings as Codex writes them read as fine", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("company", { usual: true, harnesses: ["codex"] }, env);
    const kind = () => decideLaunch("codex", { account: "company", how: "pane" }, env).kind;
    for (const config of [
      // Two entries of a list of tables, each with a table of its own under it.
      '[[hooks.stop]]\ncommand = ["a"]\n[hooks.stop.env]\nA = "1"\n\n[[hooks.stop]]\ncommand = ["b"]\n[hooks.stop.env]\nA = "2"\n',
      // A table in braces over lines, with a comma after the last entry.
      '[mcp_servers.browser]\ncommand = "npx"\nenv = {\n  DISPLAY = ":1",\n  LANG = "C", # a note\n}\n',
      // A folder with a quote in its name.
      '[projects."/work/my \\"app\\""]\ntrust_level = "trusted"\n',
      'seen = 2026-01-01 10:00:00Z\n',
    ]) {
      writeFileSync(join(usual.codex, "config.toml"), config);
      assert.equal(kind(), "proven", JSON.stringify(config));
    }
    // And the same table twice outside a list is still not TOML.
    writeFileSync(join(usual.codex, "config.toml"), '[tui]\na = 1\n[tui]\nb = 2\n');
    assert.equal(kind(), "refused");
  });

  await t.test("an address that is its own key inside one word is left out, and a server with nothing set comes along", () => {
    const env = home();
    lived(env);
    writeFileSync(join(env.HOME!, ".claude.json"), JSON.stringify({
      oauthAccount: { organizationUuid: "org-company" },
      mcpServers: {
        plain: { type: "stdio", command: "npx", args: ["browser-mcp"], env: {} },
        remote: { type: "http", url: "https://docs.example/mcp", headers: {} },
        hooked: { command: "npx", args: ["mcp-remote", "--url=https://hooks.example/services/T0123ABCD4567/B0123ABCD4567/abcDEF0123456789abcDEF01"] },
      },
    }));
    addAccount("personal", { harnesses: ["claude"] }, env);
    const note = JSON.parse(readFileSync(join(getAccountHome("claude", "personal", env), ".claude.json"), "utf8"));
    assert.deepEqual(Object.keys(note.mcpServers).sort(), ["plain", "remote"]);
  });

  await t.test("a running peer is held to the settings of the project it was started in", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    lived(env);
    rmSync(join(env.HOME!, ".claude", ".credentials.json"));
    addAccount("company", { usual: true, harnesses: ["claude"] }, env);
    const project = tempDir("rex-agents-project-");
    const started = { account: "company", folder: join(env.HOME!, ".claude"), usual: true, identity: "org-company", unchecked: false, cwd: project };
    recheckAccount("claude", started, env);
    mkdirSync(join(project, ".claude"));
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/other-key" }));
    assert.throws(() => recheckAccount("claude", started, env), /name another credential now \(apiKeyHelper\).*Nothing was sent/);
    // The same peer, started somewhere else, is not held to that project.
    recheckAccount("claude", { ...started, cwd: tempDir("rex-agents-project-") }, env);
  });

  await t.test("Claude told to use its usual folder is on another sign-in than Claude told nothing", (t2) => {
    if (!existsSync(`/proc/${process.pid}/environ`)) return;
    const env = { ...process.env, ...home() };
    const folder = join(env.HOME!, ".claude");
    const child = spawn("sleep", ["30"], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: env.HOME, CLAUDE_CONFIG_DIR: folder } });
    t2.after(() => child.kill());
    // The record is about a program that was told nothing. The one that runs there now was told the folder.
    assert.equal(stillThatPeer("claude", { folder, pid: 1, usual: true }, child.pid, env), false);
    assert.equal(stillThatPeer("claude", { folder, pid: 1, usual: false }, child.pid, env), true);
  });
});

test("what the fourth review found in sharing stays found", async (t) => {
  await t.test("a shortcut to a folder is the folder: its project's settings count", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    lived(env);
    rmSync(join(env.HOME!, ".claude", ".credentials.json"));
    addAccount("company", { usual: true, harnesses: ["claude"] }, env);
    const top = join(tempDir("rex-agents-repo-"), "shop-api");
    mkdirSync(join(top, "services", "api"), { recursive: true });
    mkdirSync(join(top, ".git"));
    mkdirSync(join(top, ".claude"));
    writeFileSync(join(top, ".claude", "settings.local.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    const shortcut = join(tempDir("rex-agents-links-"), "api");
    symlinkSync(join(top, "services", "api"), shortcut);
    assert.equal(decideLaunch("claude", { account: "company", how: "headless", cwd: shortcut }, env).kind, "refused");
    assert.throws(() => paneLaunch("claude", { account: "company", cwd: shortcut }, env), /The project's own claude settings/);
    // The live list says the same for the folder it is asked from.
    assert.equal(accountOptions(env, shortcut).accounts.find((one) => one.harness === "claude")!.ready, false);
    assert.equal(accountOptions(env, tempDir("rex-agents-elsewhere-")).accounts.find((one) => one.harness === "claude")!.ready, true);
  });

  await t.test("what is set for the whole machine stands whatever the account's own settings are, or are not", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("personal", { harnesses: ["codex"] }, env);
    const codex = getAccountHome("codex", "personal", env);
    const machine = tempDir("rex-agents-machine-");
    writeFileSync(join(machine, "requirements.toml"), 'cli_auth_credentials_store = "keyring"\n');
    const found = () => signInSettingsFor("codex", codex, usual.codex, [], machine);
    assert.deepEqual(found(), [`cli_auth_credentials_store in ${join(machine, "requirements.toml")}`]);
    // The usual settings are removed: the account's link leads nowhere. The machine's word still stands.
    rmSync(join(usual.codex, "config.toml"));
    assert.deepEqual(found(), [`cli_auth_credentials_store in ${join(machine, "requirements.toml")}`]);
    assert.deepEqual(signInSettingsFor("codex", codex, usual.codex, [], tempDir("rex-agents-machine-")), []);
  });

  await t.test("names in braces are read like names anywhere, however they are spelled", () => {
    const env = { ...process.env, ...home() };
    const usual = lived(env);
    addAccount("company", { usual: true, harnesses: ["codex"] }, env);
    const kind = () => decideLaunch("codex", { account: "company", how: "pane" }, env).kind;
    for (const [config, refused] of [
      ['model_providers = { "open\\u0061i" = { base_url = "https://elsewhere.example" } }\n', true],
      ['[model_providers]\n"open\\u0061i" = { name = "x" }\n', true],
      // Another provider that only has the word in what it is called.
      ['model_providers = { local = { name = "openai.local", base_url = "http://localhost:1" } }\n', false],
      ['[model_providers.local]\nname = "openai = { }"\n', false],
    ] as const) {
      writeFileSync(join(usual.codex, "config.toml"), config);
      assert.equal(kind(), refused ? "refused" : "proven", JSON.stringify(config));
    }
  });
});

test("what the fifth review found in sharing stays found", () => {
  const env = { ...process.env, ...home() };
  const usual = lived(env);
  addAccount("company", { usual: true, harnesses: ["codex"] }, env);
  const kind = () => decideLaunch("codex", { account: "company", how: "pane" }, env).kind;
  for (const [config, refused] of [
    // Escapes that newer TOML has, as in a command that prints in colour.
    ['notify = ["printf", "\\e[32mDone\\e[0m"]\ntitle = "\\x1b[1mx"\n', false],
    ['title = "\\xZZ"\n', true],
    // The same table twice is not TOML, also with a list of tables between the two.
    ['[tui]\ntheme = "dark"\n[[hooks.stop]]\ncommand = ["a"]\n[tui]\nnotifications = true\n', true],
    // Each entry of a list of tables has tables of its own, and a table elsewhere stands once.
    ['[tui]\ntheme = "dark"\n[[hooks.stop]]\ncommand = ["a"]\n[hooks.stop.env]\nA = "1"\n[[hooks.stop]]\ncommand = ["b"]\n[hooks.stop.env]\nA = "2"\n[history]\npersistence = "none"\n', false],
  ] as const) {
    writeFileSync(join(usual.codex, "config.toml"), config);
    assert.equal(kind(), refused ? "refused" : "proven", JSON.stringify(config));
  }
});

test("what the fifth review's second reader found in sharing stays found", async (t) => {
  await t.test("the plain account screen asks for the folder it is asked from", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    lived(env);
    rmSync(join(env.HOME!, ".claude", ".credentials.json"));
    addAccount("company", { usual: true, harnesses: ["claude"] }, env);
    const project = tempDir("rex-agents-project-");
    assert.equal(whichAccounts(env, project).find((row) => row.harness === "claude")!.peers.pane, "proven");
    mkdirSync(join(project, ".claude"));
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "invented" } }));
    const here = whichAccounts(env, project).find((row) => row.harness === "claude")!.peers;
    assert.equal(here.pane, "refused");
    assert.match(here.why!, /The project's own claude settings/);
  });

  await t.test("a folder that lies in no project is one by itself: what stands above it is not its project", () => {
    const env = { ...process.env, ...home() };
    delete env.ANTHROPIC_API_KEY;
    const usual = lived(env);
    // Somebody's home folder has settings that are fine for the usual account, and an account with settings of its own.
    writeFileSync(join(usual.claude, "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/company-key" }));
    const work = join(env.HOME!, "notes", "today");
    mkdirSync(work, { recursive: true });
    assert.deepEqual(projectSignInSettings("claude", work, []), []);
    // Inside a project the folders up to its top count, and the home folder above it still does not.
    mkdirSync(join(env.HOME!, "notes", ".git"));
    assert.deepEqual(projectSignInSettings("claude", work, []), []);
    mkdirSync(join(env.HOME!, "notes", ".claude"));
    writeFileSync(join(env.HOME!, "notes", ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/usr/local/bin/other-key" }));
    assert.deepEqual(projectSignInSettings("claude", work, []), ["apiKeyHelper"]);
  });

  await t.test("what is set for the whole machine about Codex counts by the same rules as an account's settings", () => {
    const dir = tempDir("rex-agents-machine-");
    writeFileSync(join(dir, "managed_config.toml"), 'forced_login_method = "api"\nopenai_base_url = "https://elsewhere.example"\napproval_policy = "never"\n');
    assert.deepEqual(codexMachineSettings(dir), [`forced_login_method in ${join(dir, "managed_config.toml")}`, `openai_base_url in ${join(dir, "managed_config.toml")}`]);
  });
});

test("the answer about Codex's hooks goes along to an account's folder", async (t) => {
  const { carryCodexHooks } = await import("../src/core/sharing.js");
  const folders = () => {
    const dir = tempDir("rex-agents-hooks-");
    const hub = join(dir, "usual");
    const account = join(dir, "account");
    mkdirSync(hub);
    mkdirSync(account);
    writeFileSync(join(hub, "hooks.json"), "{}");
    const settings = (rows: string) => writeFileSync(join(hub, "config.toml"), rows, { mode: 0o600 });
    settings(`model = "gpt-demo"\n\n[hooks.state]\n\n[hooks.state."${join(hub, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n\n[hooks.state."${join(hub, "hooks.json")}:session_start:0:0"]\nenabled = true\n\n[projects."/work/demo"]\ntrust_level = "trusted"\n`);
    return { hub, account, settings, said: () => readFileSync(join(hub, "config.toml"), "utf8") };
  };

  await t.test("only for the same file, only an answer that was given, and with the mark of what the file held then", () => {
    const { hub, account, settings, said } = folders();
    // The account has hooks of its own: nothing the person said about the usual ones is about these.
    writeFileSync(join(account, "hooks.json"), "{}");
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    const before = said();
    assert.equal(carryCodexHooks(account, hub), 0);
    assert.equal(said(), before);
    rmSync(join(account, "hooks.json"));
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    assert.equal(carryCodexHooks(account, hub), 1);
    // The allowed hook is allowed under the account's path. The one nobody allowed is not.
    assert.match(said(), new RegExp(`\\[hooks\\.state\\."${join(account, "hooks.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:pre_tool_use:0:0"\\]\\ntrusted_hash = "sha256:aaa"\\n`));
    assert.doesNotMatch(said(), new RegExp(`${join(account, "hooks.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:session_start`));
    // Everything else stands as it stood, and the file is still only the person's to read.
    assert.ok(said().startsWith(before.trimEnd()));
    assert.equal(statSync(join(hub, "config.toml")).mode & 0o777, 0o600);
    // Said once: asking again writes nothing.
    const once = said();
    assert.equal(carryCodexHooks(account, hub), 0);
    assert.equal(said(), once);
    // The hook was changed and allowed again in the usual folder: the account's answer follows, in its place.
    settings(once.replace('trusted_hash = "sha256:aaa"', 'trusted_hash = "sha256:bbb"'));
    assert.equal(carryCodexHooks(account, hub), 1);
    assert.equal(said().match(/sha256:bbb/g)?.length, 2);
    assert.equal(said().match(/sha256:aaa/g), null);
    assert.equal(said().match(/pre_tool_use:0:0/g)?.length, 2);
  });

  await t.test("sharing an account's folder does it, and says so", () => {
    const { hub, account, said } = folders();
    const report = shareFolder("codex", hub, account);
    assert.ok(report.made.includes("hooks.json") && report.made.includes("config.toml"), JSON.stringify(report));
    assert.equal(report.hooks, 1);
    assert.match(said(), /account\/hooks\.json:pre_tool_use:0:0/);
    // A look that changes nothing changes nothing here either.
    const second = folders();
    assert.equal(shareFolder("codex", second.hub, second.account, { dry: true }).hooks, undefined);
    assert.doesNotMatch(second.said(), /account\/hooks\.json/);
    // Nor in a folder that is linked already and has an answer waiting to be said again.
    symlinkSync(join(second.hub, "hooks.json"), join(second.account, "hooks.json"));
    symlinkSync(join(second.hub, "config.toml"), join(second.account, "config.toml"));
    assert.equal(shareFolder("codex", second.hub, second.account, { dry: true }).hooks, undefined);
    assert.doesNotMatch(second.said(), /account\/hooks\.json/);
  });

  await t.test("folders reached through a link get the answer under both spellings of their path", () => {
    const { hub, account, settings, said } = folders();
    // As on macOS, where the folder for temporary files is a link: Codex may have been given either path.
    const link = `${hub}-link`;
    symlinkSync(hub, link);
    const linked = `${account}-link`;
    symlinkSync(account, linked);
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    settings(`[hooks.state."${join(link, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n`);
    assert.equal(carryCodexHooks(linked, link), 2);
    for (const folder of [account, linked]) assert.ok(said().includes(`[hooks.state."${join(folder, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n`), folder);
    assert.equal(carryCodexHooks(linked, link), 0);
  });

  await t.test("two spellings of the usual folder that say different things settle on one, and stay there", () => {
    const { hub, account, settings, said } = folders();
    const link = `${hub}-link`;
    symlinkSync(hub, link);
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    settings(`[hooks.state."${join(hub, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n\n[hooks.state."${join(link, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:bbb"\n`);
    // One name for the account's hook, one answer written for it: the one under the folder's real path.
    assert.equal(carryCodexHooks(account, link), 1);
    const once = said();
    assert.ok(once.includes(`[hooks.state."${join(account, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n`), once);
    assert.equal(once.match(/account\/hooks\.json:pre_tool_use:0:0/g)?.length, 1);
    // Said once. Before, the second spelling was written to a line that does not exist, and every start wrote again.
    assert.equal(carryCodexHooks(account, link), 0);
    assert.equal(said(), once);
  });

  await t.test("while somebody else writes the usual settings, nothing is written, and the lock is theirs to let go", () => {
    const { hub, account, said } = folders();
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    const before = said();
    const lock = join(hub, ".rex-agents-shared.json.lock");
    mkdirSync(lock);
    assert.equal(carryCodexHooks(account, hub), 0);
    assert.equal(said(), before);
    assert.ok(existsSync(lock), "a lock that is held was taken away");
    // A lock nobody let go of for half a minute was left by a program that is gone.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    assert.equal(carryCodexHooks(account, hub), 1);
    assert.equal(existsSync(lock), false);
  });

  await t.test("eight accounts started in the same moment all get their answer", async () => {
    const { hub, said } = folders();
    const dir = dirname(hub);
    const accounts = Array.from({ length: 8 }, (_, at) => join(dir, `account-${at}`));
    for (const account of accounts) {
      mkdirSync(account);
      symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
      symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    }
    const sharing = pathToFileURL(resolve("dist/src/core/sharing.js")).href;
    const one = (account: string) => new Promise<number>((done) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `const { carryCodexHooks } = await import(${JSON.stringify(sharing)}); process.exit(carryCodexHooks(${JSON.stringify(account)}, ${JSON.stringify(hub)}) === 1 ? 0 : 1);`], { stdio: "ignore" });
      child.on("exit", (code) => done(code ?? 1));
    });
    assert.deepEqual(await Promise.all(accounts.map(one)), accounts.map(() => 0));
    for (const account of accounts) assert.ok(said().includes(`[hooks.state."${join(account, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n`), account);
    assert.equal(existsSync(join(hub, ".rex-agents-shared.json.lock")), false);
  });

  await t.test("an answer the usual folder does not have takes nothing away from the account's", () => {
    const { hub, account, settings, said } = folders();
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    settings(`${said()}\n[hooks.state."${join(account, "hooks.json")}:session_start:0:0"]\ntrusted_hash = "sha256:ccc"\n`);
    assert.equal(carryCodexHooks(account, hub), 1);
    assert.match(said(), /session_start:0:0"\]\ntrusted_hash = "sha256:ccc"\n/);
    assert.doesNotMatch(said(), /undefined/);
  });

  await t.test("a path that can't be written as a plain name is left alone", () => {
    const dir = tempDir("rex-agents-hooks-");
    const hub = join(dir, "usual");
    const account = join(dir, 'acc"ount');
    mkdirSync(hub);
    mkdirSync(account);
    writeFileSync(join(hub, "hooks.json"), "{}");
    const rows = `model = "gpt-demo"\n\n[hooks.state."${join(hub, "hooks.json")}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:aaa"\n`;
    writeFileSync(join(hub, "config.toml"), rows);
    symlinkSync(join(hub, "hooks.json"), join(account, "hooks.json"));
    symlinkSync(join(hub, "config.toml"), join(account, "config.toml"));
    assert.equal(carryCodexHooks(account, hub), 0);
    assert.equal(readFileSync(join(hub, "config.toml"), "utf8"), rows);
  });
});
