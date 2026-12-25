import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  accountShellLines,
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
