import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import { runHeadlessPeer } from "../src/core/spawn.js";
import {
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
  whichAccounts,
} from "../src/core/accounts.js";

/** A home folder where a company account is signed in to Claude and Codex in the usual places. */
function home(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-accounts-"));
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
  assert.deepEqual(note.profiles.claude, { company: { home: null, identity: "org-company" } });
  assert.deepEqual(note.profiles.codex, { company: { home: null, identity: "acct-company" } });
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
      args: ["-e", "console.log('home=' + (process.env.CODEX_HOME ?? 'usual'))"],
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
  assert.deepEqual(accountCommandPrefix(resolveAccountLaunch("claude", "personal", env)), ["/usr/bin/env", `CLAUDE_CONFIG_DIR=${folder}`]);
  assert.deepEqual(accountCommandPrefix(resolveAccountLaunch("claude", "company", env)), ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]);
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
