/**
 * Named accounts for the harnesses: which sign-in a harness uses, and how to start one on another.
 *
 * A harness keeps its sign-in in one folder, and an environment variable moves that folder. An account
 * here is a name for one sign-in, with one folder per harness. Nothing is ever switched on its own:
 * a launch uses another account only when it was asked to with `--account`.
 *
 * The note written here (`accounts.json`) is read by other tools, so its shape is a contract:
 *
 *   {"version": 1,
 *    "accounts": {"company": {"label": "Company"}},
 *    "profiles": {"claude": {"company": {"home": null, "identity": "<number the provider gives>"}}}}
 *
 * `home: null` is the harness's usual folder. `identity` is the provider's number for the account, never
 * an address, a name or a key.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface AccountProfile {
  /** The folder with the sign-in. `null` is the harness's usual folder. */
  home: string | null;
  /** The provider's number for whoever signed in there when it was recorded. */
  identity: string | null;
}

export interface AccountsNote {
  version: 1;
  accounts: Record<string, { label: string }>;
  profiles: Record<string, Record<string, AccountProfile>>;
}

interface AccountHarness {
  /** The variable that moves the folder with the sign-in. */
  variable: string;
  /** That folder without the variable, seen from the home folder. */
  usual: string;
  /** Whether the provider's number for the account can be read. */
  checks: boolean;
}

/** Harnesses whose sign-in can be moved with a variable. Antigravity has none, so it is not here. */
export const ACCOUNT_HARNESSES: Readonly<Record<string, AccountHarness>> = {
  claude: { variable: "CLAUDE_CONFIG_DIR", usual: ".claude", checks: true },
  codex: { variable: "CODEX_HOME", usual: ".codex", checks: true },
  pi: { variable: "PI_CODING_AGENT_DIR", usual: join(".pi", "agent"), checks: false },
};

export type SignInState =
  /** The recorded account is the one signed in. */
  | "ok"
  /** Somebody else is signed in there. */
  | "other"
  /** Nobody is signed in there. */
  | "signed_out"
  /** Somebody is signed in, and no number was recorded yet. */
  | "unrecorded"
  /** This harness doesn't say who is signed in. */
  | "unchecked";

export interface ProfileRow {
  account: string;
  label: string;
  harness: string;
  /** The folder in use, resolved. */
  home: string;
  usual: boolean;
  state: SignInState;
  /** Another named account that is signed in there instead. */
  signedInAs: string | null;
}

export interface WhichRow {
  harness: string;
  /** The account this environment starts the harness on. `null` when the folder isn't a named one. */
  account: string | null;
  label: string | null;
  home: string;
  state: SignInState | "unnamed";
  signedInAs: string | null;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function getAccountsPath(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(config, "rex-agents", "accounts.json");
}

/** Where a new account keeps a harness's sign-in. */
export function getAccountHome(harness: string, account: string, env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(data, "rex-agents", "accounts", harness, account);
}

function usualHome(harness: string, env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ACCOUNT_HARNESSES[harness]!.usual);
}

function emptyNote(): AccountsNote {
  return { version: 1, accounts: {}, profiles: {} };
}

export function readAccounts(env: NodeJS.ProcessEnv = process.env): AccountsNote {
  const path = getAccountsPath(env);
  if (!existsSync(path)) return emptyNote();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON. Fix or remove it; nothing was changed.`);
  }
  const note = parsed as Partial<AccountsNote> | null;
  if (!note || typeof note !== "object" || note.version !== 1) {
    throw new Error(`${path} is not a version 1 accounts note. Nothing was changed.`);
  }
  return { version: 1, accounts: note.accounts ?? {}, profiles: note.profiles ?? {} };
}

function writeAccounts(note: AccountsNote, env: NodeJS.ProcessEnv): void {
  const path = getAccountsPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Who is signed in there, as the number the provider gives the account. These files also hold the keys
 * to the account: only that number leaves this function.
 */
export function signedInIdentity(harness: string, home: string, usual: boolean): string | null {
  if (harness === "claude") {
    // In its usual place Claude keeps this file beside its folder, not in it.
    const file = usual ? join(dirname(home), ".claude.json") : join(home, ".claude.json");
    const account = readJson(file)?.oauthAccount as Record<string, unknown> | undefined;
    return text(account?.organizationUuid) ?? text(account?.accountUuid);
  }
  if (harness === "codex") {
    const tokens = readJson(join(home, "auth.json"))?.tokens as Record<string, unknown> | undefined;
    return text(tokens?.account_id);
  }
  return null;
}

function checkHarness(harness: string): AccountHarness {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known) {
    throw new Error(
      `No accounts for "${harness}". Accounts work for ${Object.keys(ACCOUNT_HARNESSES).join(", ")}: ` +
        "their sign-in folder can be moved. Antigravity has one sign-in per machine user.",
    );
  }
  return known;
}

function checkName(name: string | undefined): string {
  if (!name || !NAME.test(name)) {
    throw new Error("An account name is 1 to 32 lowercase letters, digits or dashes, for example: personal");
  }
  return name;
}

function profileHome(harness: string, profile: AccountProfile, env: NodeJS.ProcessEnv): { home: string; usual: boolean } {
  return profile.home === null ? { home: usualHome(harness, env), usual: true } : { home: resolve(profile.home), usual: false };
}

function stateOf(harness: string, profile: AccountProfile, note: AccountsNote, env: NodeJS.ProcessEnv): { state: SignInState; signedInAs: string | null } {
  const { home, usual } = profileHome(harness, profile, env);
  if (!ACCOUNT_HARNESSES[harness]!.checks) return { state: "unchecked", signedInAs: null };
  const now = signedInIdentity(harness, home, usual);
  if (!now) return { state: "signed_out", signedInAs: null };
  if (profile.identity === now) return { state: "ok", signedInAs: null };
  // A sign-in that already has another name is that account, whatever this folder was meant for.
  const other = Object.entries(note.profiles[harness] ?? {}).find(([, p]) => p !== profile && p.identity === now)?.[0] ?? null;
  if (other) return { state: "other", signedInAs: other };
  if (!profile.identity) return { state: "unrecorded", signedInAs: null };
  return { state: "other", signedInAs: null };
}

/** Every account on every harness it has a folder for, with who is signed in there now. */
export function listProfiles(env: NodeJS.ProcessEnv = process.env): ProfileRow[] {
  const note = readAccounts(env);
  const rows: ProfileRow[] = [];
  for (const account of Object.keys(note.accounts).sort()) {
    for (const harness of Object.keys(ACCOUNT_HARNESSES)) {
      const profile = note.profiles[harness]?.[account];
      if (!profile) continue;
      const { home, usual } = profileHome(harness, profile, env);
      rows.push({ account, label: note.accounts[account]!.label, harness, home, usual, ...stateOf(harness, profile, note, env) });
    }
  }
  return rows;
}

/** The account a harness would start on in this environment. */
export function whichAccounts(env: NodeJS.ProcessEnv = process.env): WhichRow[] {
  const note = readAccounts(env);
  return Object.entries(ACCOUNT_HARNESSES).map(([harness, known]) => {
    const told = env[known.variable]?.trim();
    const home = told ? resolve(told) : usualHome(harness, env);
    const found = Object.entries(note.profiles[harness] ?? {}).find(([, profile]) => profileHome(harness, profile, env).home === home);
    if (!found) return { harness, account: null, label: null, home, state: "unnamed" as const, signedInAs: null };
    const [account, profile] = found;
    return { harness, account, label: note.accounts[account]?.label ?? account, home, ...stateOf(harness, profile, note, env) };
  });
}

export interface AddAccountOptions {
  label?: string;
  harnesses?: readonly string[];
  /** Name the sign-ins in the harnesses' usual folders, instead of making new folders. */
  usual?: boolean;
}

/**
 * Names an account and gives it a folder on each harness. With `usual` it names what is already signed in
 * in the usual folders. Otherwise it makes empty folders, and somebody signs in there once.
 */
export function addAccount(nameIn: string | undefined, opts: AddAccountOptions = {}, env: NodeJS.ProcessEnv = process.env): ProfileRow[] {
  const name = checkName(nameIn);
  const label = (opts.label ?? name[0]!.toUpperCase() + name.slice(1)).trim();
  if (!label || label.length > 24 || label.includes("@") || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new Error("A label is 1 to 24 characters and never an address. It is what shows on screens that get shared.");
  }
  const harnesses = (opts.harnesses?.length ? opts.harnesses : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
  const note = readAccounts(env);
  for (const harness of harnesses) {
    const profiles = (note.profiles[harness] ??= {});
    if (profiles[name]) continue;
    if (opts.usual) {
      const taken = Object.entries(profiles).find(([, profile]) => profile.home === null)?.[0];
      if (taken) throw new Error(`The usual ${harness} folder is already named "${taken}". Remove that first, or leave out --usual.`);
      profiles[name] = { home: null, identity: null };
    } else {
      const home = getAccountHome(harness, name, env);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      chmodSync(home, 0o700);
      profiles[name] = { home, identity: null };
    }
  }
  note.accounts[name] = { label };
  recordIdentities(note, name, harnesses, env);
  writeAccounts(note, env);
  return listProfiles(env).filter((row) => row.account === name);
}

/** Writes down who is signed in in an account's folders now. Refuses a sign-in that already has another name. */
function recordIdentities(note: AccountsNote, name: string, harnesses: readonly string[], env: NodeJS.ProcessEnv): void {
  for (const harness of harnesses) {
    const profile = note.profiles[harness]?.[name];
    if (!profile || !ACCOUNT_HARNESSES[harness]!.checks) continue;
    const { home, usual } = profileHome(harness, profile, env);
    const now = signedInIdentity(harness, home, usual);
    if (!now) continue;
    const other = Object.entries(note.profiles[harness] ?? {}).find(([account, p]) => account !== name && p.identity === now)?.[0];
    if (other) {
      throw new Error(
        `The ${harness} sign-in in ${home} is the one named "${other}". ` +
          `Two names for one sign-in would hide which plan is used. Sign in there with the other account, then run this again.`,
      );
    }
    profile.identity = now;
  }
}

/** After signing in: records who is signed in in this account's folders. */
export function adoptAccount(nameIn: string | undefined, harnessesIn: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env): ProfileRow[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  if (!note.accounts[name]) throw new Error(`No account named "${name}". Add it with: rex-agents account add ${name}`);
  const harnesses = (harnessesIn?.length ? harnessesIn : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
  recordIdentities(note, name, harnesses, env);
  writeAccounts(note, env);
  return listProfiles(env).filter((row) => row.account === name && harnesses.includes(row.harness));
}

/** Forgets a name. The folder and its sign-in stay where they are. */
export function removeAccount(nameIn: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  if (!note.accounts[name]) throw new Error(`No account named "${name}".`);
  const kept: string[] = [];
  for (const [harness, profiles] of Object.entries(note.profiles)) {
    const profile = profiles[name];
    if (profile?.home) kept.push(profile.home);
    delete profiles[name];
    if (Object.keys(profiles).length === 0) delete note.profiles[harness];
  }
  delete note.accounts[name];
  writeAccounts(note, env);
  return kept;
}

export interface AccountLaunch {
  account: string;
  label: string;
  harness: string;
  variable: string;
  /** The folder to start in. `null`: the usual one, so the variable must be unset. */
  home: string | null;
}

/**
 * What a launch on this account needs. Refuses when the folder has nobody signed in, or somebody other than
 * the recorded account: starting there would spend another plan than the one that was named.
 */
export function resolveAccountLaunch(harness: string, nameIn: string | undefined, env: NodeJS.ProcessEnv = process.env): AccountLaunch {
  const name = checkName(nameIn);
  const known = checkHarness(harness);
  const note = readAccounts(env);
  const profile = note.profiles[harness]?.[name];
  if (!note.accounts[name] || !profile) {
    const have = Object.keys(note.profiles[harness] ?? {});
    throw new Error(
      `No ${harness} account named "${name}". ` +
        (have.length ? `There ${have.length === 1 ? "is" : "are"}: ${have.join(", ")}.` : `Add one with: rex-agents account add ${name}`),
    );
  }
  const { home } = profileHome(harness, profile, env);
  const { state, signedInAs } = stateOf(harness, profile, note, env);
  const label = note.accounts[name]!.label;
  if (state === "signed_out") {
    throw new Error(`Nobody is signed in to ${harness} for "${name}". Sign in once: ${signInHint(harness, profile.home)}`);
  }
  if (state === "other") {
    throw new Error(
      `${harness} for "${name}" is signed in as ${signedInAs ? `"${signedInAs}"` : "an account without a name"}, not as the one recorded. ` +
        `Nothing was started. Sign in there with the right account, or record this one: rex-agents account adopt ${name} ${harness}`,
    );
  }
  if (state === "unrecorded") {
    throw new Error(`"${name}" has a ${harness} sign-in that was never recorded. Check it is the right one, then: rex-agents account adopt ${name} ${harness}`);
  }
  return { account: name, label, harness, variable: known.variable, home: profile.home === null ? null : home };
}

/** The environment for a harness started on that account. */
export function applyAccountLaunch(launch: AccountLaunch, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  if (launch.home === null) delete next[launch.variable];
  else next[launch.variable] = launch.home;
  return next;
}

/**
 * The environment for reading what a peer on that account wrote. The peer already runs, so nothing is checked:
 * this only points at the folder it was started with. An account that is no longer named changes nothing.
 */
export function accountFolderEnv(harness: string, account: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const known = ACCOUNT_HARNESSES[harness];
  if (!account || !known) return env;
  let profile: AccountProfile | undefined;
  try {
    profile = readAccounts(env).profiles[harness]?.[account];
  } catch {
    return env;
  }
  if (!profile) return env;
  return applyAccountLaunch({ account, label: account, harness, variable: known.variable, home: profile.home }, env);
}

/**
 * The environment for reading what a running harness wrote, from the folder that process itself was told to use.
 * A person may have started it on another account than the caller's shell is on. Where the system doesn't show a
 * process's environment (macOS), or the process isn't ours, this changes nothing.
 */
export function processFolderEnv(harness: string, pid: number | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !pid || !Number.isInteger(pid) || pid <= 0) return env;
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return env;
  }
  if (!raw) return env;
  const told = raw.split("\0").find((entry) => entry.startsWith(`${known.variable}=`))?.slice(known.variable.length + 1).trim();
  const next = { ...env };
  if (told) next[known.variable] = told;
  else delete next[known.variable];
  return next;
}

/** The environment for a new peer on that account, after checking the sign-in. Without an account, unchanged. */
export function accountLaunchEnv(harness: string, account: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return account ? applyAccountLaunch(resolveAccountLaunch(harness, account, env), env) : env;
}

/** The words that start a program with that account's folder, for a pane that inherits nothing from the caller. */
export function accountCommandPrefix(launch: AccountLaunch): string[] {
  return ["/usr/bin/env", ...(launch.home === null ? ["-u", launch.variable] : [`${launch.variable}=${launch.home}`])];
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function signInHint(harness: string, home: string | null): string {
  const variable = ACCOUNT_HARNESSES[harness]!.variable;
  const start = home === null ? harness : `${variable}=${quote(home)} ${harness}`;
  return harness === "codex" ? `${start} login` : `${start}  (then /login)`;
}

/** Lines for a shell to `eval`, so that harnesses started from it use this account. */
export function accountShellLines(nameIn: string | undefined, harnessesIn: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  if (!note.accounts[name]) throw new Error(`No account named "${name}".`);
  const harnesses = harnessesIn?.length ? harnessesIn : Object.keys(ACCOUNT_HARNESSES).filter((h) => note.profiles[h]?.[name]);
  if (harnesses.length === 0) throw new Error(`"${name}" has no folder on any harness yet.`);
  // All of them are checked before one line is printed: half a switch is worse than none.
  return harnesses.map((harness) => {
    const launch = resolveAccountLaunch(harness, name, env);
    return launch.home === null ? `unset ${launch.variable}` : `export ${launch.variable}=${quote(launch.home)}`;
  });
}

/** A shell function that makes `acct use NAME` change the shell it is typed in. */
export const ACCOUNT_SHELL_FUNCTION = `acct() {
  if [ "$1" = use ]; then
    shift
    _acct_lines="$(command rex-agents account env "$@")" || return 1
    eval "$_acct_lines"
    unset _acct_lines
    command rex-agents account which
  else
    command rex-agents account "$@"
  fi
}`;
