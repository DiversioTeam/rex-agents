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

import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { redactSecrets } from "../security/redact.js";
import { type Seeded, type ShareReport, UNREADABLE, mendShare, projectSignInSettings, seedClaudeNote, shareFolder, sharesConversations, signInSettingsFor, unreadableSettings } from "./sharing.js";

export interface AccountProfile {
  /** The folder with the sign-in. `null` is the harness's usual folder. */
  home: string | null;
  /** The provider's number for whoever signed in there when it was recorded. */
  identity: string | null;
}

export interface AccountsNote {
  version: 1;
  /**
   * `takesOver`: the person said that an agent may move its own work to this account without asking, when the
   * account it runs on is about to run out. Never set by anything but `account takeover NAME on`.
   */
  accounts: Record<string, { label: string; takesOver?: true }>;
  profiles: Record<string, Record<string, AccountProfile>>;
}

interface AccountHarness {
  /** The variable that moves the folder with the sign-in. */
  variable: string;
  /** That folder without the variable, seen from the home folder. */
  usual: string;
  /** Whether the provider's number for the account can be read. */
  checks: boolean;
  /**
   * The harness keeps its sign-in beside its usual folder, and inside the folder once the variable names one. So
   * the variable set to the usual folder is another place than the usual one.
   */
  beside?: boolean;
  /**
   * Variables that make the harness use another credential than the sign-in in its folder: a key, a token or
   * another provider. Each provider ranks these above its own sign-in.
   */
  overrides: readonly string[];
  /**
   * Of those, the ones a peer started without a pane really gets and really reads. Only these can stand in for a
   * sign-in: a pane inherits nothing from the caller, and a headless peer is started without `CLAUDE_CODE_*`.
   */
  keys: readonly string[];
  /** Taken away from a peer on a named account as well, though the harness is not known to read them. */
  strips?: readonly string[];
}

/** Harnesses whose sign-in can be moved with a variable. Antigravity has none, so it is not here. */
export const ACCOUNT_HARNESSES: Readonly<Record<string, AccountHarness>> = Object.assign(Object.create(null) as Record<string, AccountHarness>, {
  claude: {
    variable: "CLAUDE_CONFIG_DIR",
    usual: ".claude",
    checks: true,
    beside: true,
    overrides: [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_AWS_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_GATEWAY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    ],
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  },
  // Codex takes a key from the environment only under these two names. OPENAI_API_KEY is what other tools use.
  codex: {
    variable: "CODEX_HOME",
    usual: ".codex",
    checks: true,
    overrides: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"],
    keys: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
    strips: ["OPENAI_API_KEY"],
  },
  pi: { variable: "PI_CODING_AGENT_DIR", usual: join(".pi", "agent"), checks: false, overrides: [], keys: [] },
});

/** Everything a peer on a named account is started without. */
function stripped(harness: string, env: NodeJS.ProcessEnv): string[] {
  const known = ACCOUNT_HARNESSES[harness];
  return [...new Set([...(known?.overrides ?? []), ...(known?.strips ?? []), ...accountOverrides(harness, env)])];
}

/** A map that has only what was put into it: no name is found in it because every object has one ("constructor"). */
function bare<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** The names of the variables set here that would be used instead of the sign-in. Never their values. */
export function accountOverrides(harness: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const known = ACCOUNT_HARNESSES[harness]?.overrides ?? [];
  // A switch to another provider that is newer than this list still starts with the same words.
  const more = harness === "claude" ? Object.keys(env).filter((name) => /^CLAUDE_CODE_USE_[A-Z0-9_]+$/.test(name) && !known.includes(name)) : [];
  return [...known, ...more.sort()].filter((name) => Boolean(env[name]?.trim()));
}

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
  | "unchecked"
  /** Somebody may be signed in and it can't be told who: a link where the sign-in belongs, or a file that can't be understood. */
  | "unknown";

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
  /** Variables set in this environment that the harness would use instead of this sign-in. Names only. */
  overriddenBy: string[];
  /** What a peer started from this shell would do, in a pane and without one: the same decision a launch gets. */
  peers: { pane: LaunchDecision["kind"]; headless: LaunchDecision["kind"]; why: string | null; keys: string[] };
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** What a provider's number for an account looks like. Anything else, an address for one, is not recorded or shown. */
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** How keys and tokens begin: a short word for their kind, then a dash or an underscore. "atlas-1" is not one. */
const SHAPED_LIKE_A_KEY = /^(sk|pk|rk|rt|at|hf|key|tok|token|secret|bearer|ghp|gho|ghs|ghu|github_pat|glpat|xox[a-z])[-_]|^eyJ/i;

/** A provider's number, and nothing that has the shape of a key or a token. */
function goodIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    IDENTITY.test(value) &&
    !SHAPED_LIKE_A_KEY.test(value) &&
    !/^[\w-]+\.[\w-]+\.[\w-]*$/.test(value) &&
    redactSecrets(value) === value
  );
}

/** What may be shown on a screen that gets shared: short, no address, and nothing that is not seen or turns text around. */
function goodLabel(label: unknown): label is string {
  return (
    typeof label === "string" &&
    label.trim().length > 0 &&
    label.length <= 24 &&
    !/[@\uff20\ufe6b]/.test(label) &&
    !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u3164\u115f\u1160\uffa0]/u.test(label) &&
    redactSecrets(label) === label
  );
}

export function getAccountsPath(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return resolve(config, "rex-agents", "accounts.json");
}

/** Where a new account keeps a harness's sign-in. */
export function getAccountHome(harness: string, account: string, env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return resolve(data, "rex-agents", "accounts", harness, account);
}

function usualHome(harness: string, env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ACCOUNT_HARNESSES[harness]!.usual);
}

/** The harness's usual folder: what an account's own folder shares with. */
export function usualFolder(harness: string, env: NodeJS.ProcessEnv = process.env): string {
  return usualHome(harness, env);
}

/** Every folder a harness may run from on this machine: the usual one, each named account's, and the shell's. */
export function foldersOf(harness: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known) return [];
  const found = [usualHome(harness, env)];
  const told = env[known.variable]?.trim();
  if (told) found.push(resolve(told));
  try {
    for (const profile of Object.values(readAccounts(env).profiles[harness] ?? {})) found.push(profileHome(harness, profile, env).home);
  } catch {
    // A note that can't be read names no folders.
  }
  return [...new Set(found)];
}

function emptyNote(): AccountsNote {
  return { version: 1, accounts: bare(), profiles: bare() };
}

export function readAccounts(env: NodeJS.ProcessEnv = process.env): AccountsNote {
  const path = getAccountsPath(env);
  let parsed: unknown;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    // No note is no names. A note that is there and can't be reached is not that: a link whose end is missing,
    // a folder that may not be entered. Then nobody knows which account is which, and that is said.
    // A path that runs through a file, as when the settings folder is set to /dev/null, can hold no note either.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") return emptyNote();
    if (code === "ENOENT" && !danglingLink(path)) return emptyNote();
    throw new Error(`${path} can't be read. Check who may read it and where it points; nothing was changed.`);
  }
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON. Fix or remove it; nothing was changed.`);
  }
  const note = parsed as Partial<AccountsNote> | null;
  if (!note || typeof note !== "object" || note.version !== 1) {
    throw new Error(`${path} is not a version 1 accounts note. Nothing was changed.`);
  }
  // The note may have been written by hand or by another tool. Only what has the shape of a name, a label, a
  // folder and a provider's number is used, so nothing else in it can reach a screen or a command. What is not
  // used is kept as it is and written back untouched: it may be somebody else's.
  // A list where names belong, or text where an entry belongs, is not something this version can change.
  let unwritable: string | null = null;
  for (const [key, value] of [["accounts", note.accounts], ["profiles", note.profiles]] as const) {
    if (value !== undefined && plain(value) !== value) unwritable = key;
  }
  for (const [harness, byName] of Object.entries(plain(note.profiles))) {
    if (ACCOUNT_HARNESSES[harness] && plain(byName) !== byName) unwritable = `profiles.${harness}`;
  }
  // Where the note says something about a harness that was not understood. From then on nobody can tell which
  // account a folder of that harness belongs to unless it matches an entry that was understood.
  const skipped: string[] = [];
  if (unwritable === "accounts" || unwritable === "profiles") skipped.push(unwritable);
  const accounts: AccountsNote["accounts"] = bare();
  for (const [name, value] of Object.entries(plain(note.accounts))) {
    // Text or a list where an entry belongs is somebody's own note. It is kept, and it is not an account.
    if (!goodName(name) || plain(value) !== value) continue;
    const label = (value as { label?: unknown } | null)?.label;
    // A label that may not be shown is not shown. The account still works under its name.
    accounts[name] = { label: goodLabel(label) ? label : name[0]!.toUpperCase() + name.slice(1), ...((value as { takesOver?: unknown }).takesOver === true ? { takesOver: true as const } : {}) };
  }
  const profiles: AccountsNote["profiles"] = bare();
  for (const [harness, byName] of Object.entries(plain(note.profiles))) {
    if (!ACCOUNT_HARNESSES[harness]) continue;
    if (plain(byName) !== byName) skipped.push(`profiles.${harness}`);
    for (const [name, value] of Object.entries(plain(byName))) {
      const profile = value as Partial<AccountProfile> | null;
      if (!accounts[name] || !profile || typeof profile !== "object") {
        skipped.push(`profiles.${harness}.${goodName(name) ? name : "(a name that can't be shown)"}`);
        continue;
      }
      // The usual folder is said with an explicit null. Anything else that is not a whole path is a mistake, and a
      // mistake must not turn into the usual folder: that is another account.
      const home = profile.home;
      if (home !== null && !(typeof home === "string" && isAbsolute(home))) {
        skipped.push(`profiles.${harness}.${name}`);
        continue;
      }
      const identity = goodIdentity(profile.identity) ? profile.identity : null;
      const kept: AccountProfile = { home, identity };
      // Something is recorded there that is not a provider's number. It is not thrown away and not trusted:
      // nobody can tell who belongs in that folder until it is adopted again.
      if (identity === null && profile.identity !== null && profile.identity !== undefined) unusable.add(kept);
      (profiles[harness] ??= bare())[name] = kept;
    }
  }
  const clean: AccountsNote = { version: 1, accounts, profiles };
  const labels = new Map(Object.entries(accounts).map(([name, value]) => [name, value.label]));
  asRead.set(clean, { raw: note as Record<string, unknown>, used: usedKeys(clean), labels, unwritable, skipped });
  return clean;
}

/**
 * What the note says about accounts and was not understood, by where it stands in the note. Never the contents:
 * they may be anything.
 */
export function noteTrouble(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...(asRead.get(readAccounts(env))?.skipped ?? [])];
}

/** Whether accounts are in use for this harness at all: something is named, or something was written and not understood. */
export function hasNamedAccounts(harness: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!ACCOUNT_HARNESSES[harness]) return false;
  let note: AccountsNote;
  try {
    note = readAccounts(env);
  } catch {
    return true;
  }
  return Object.keys(note.profiles[harness] ?? {}).length > 0 || murky(note, harness);
}

/** Whether something the note says about this harness was not understood. */
function murky(note: AccountsNote, harness: string): boolean {
  const skipped = asRead.get(note)?.skipped ?? [];
  return skipped.some((where) => where === "accounts" || where === "profiles" || where === `profiles.${harness}` || where.startsWith(`profiles.${harness}.`));
}

/** Profiles whose recorded number could not be used. They hold a launch back until somebody adopts again. */
const unusable = new WeakSet<AccountProfile>();

/** A name for an account: short, plain, and nothing that looks like a key. */
function goodName(name: string): boolean {
  return NAME.test(name) && !SHAPED_LIKE_A_KEY.test(name) && redactSecrets(name) === name;
}

/** Whether the path, or a folder on the way to it, is a link whose end is missing: settings kept elsewhere and not there now. */
function danglingLink(path: string): boolean {
  for (let at = path; ; at = dirname(at)) {
    if (isLink(at) && !existsSync(at)) return true;
    if (dirname(at) === at) return false;
  }
}

/** What a note looked like when it was read, which of its entries were understood, and the labels shown for them. */
const asRead = new WeakMap<AccountsNote, { raw: Record<string, unknown>; used: Set<string>; labels: Map<string, string>; unwritable: string | null; skipped: string[] }>();

function usedKeys(note: AccountsNote): Set<string> {
  const keys = new Set<string>(Object.keys(note.accounts).map((name) => `a/${name}`));
  for (const [harness, byName] of Object.entries(note.profiles)) for (const name of Object.keys(byName)) keys.add(`p/${harness}/${name}`);
  return keys;
}

function plain(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * What goes back into the file: the entries that were understood as they are now, and everything else exactly as
 * it was read. An entry that was understood and is gone now was removed on purpose.
 */
function forWriting(note: AccountsNote): Record<string, unknown> {
  const before = asRead.get(note);
  const raw = before?.raw ?? {};
  const used = before?.used ?? new Set<string>();
  // Maps that hold only what is put into them, so a name such as "__proto__" in the note is kept like any other.
  const accounts = bare<unknown>();
  for (const [name, value] of Object.entries(plain(raw.accounts))) if (!used.has(`a/${name}`)) accounts[name] = value;
  for (const [name, value] of Object.entries(note.accounts)) {
    const was = plain(plain(raw.accounts)[name]);
    // A label that nobody changed stays as it was written, also one that is not shown.
    const untouched = before?.labels.get(name) === value.label && "label" in was;
    const out: Record<string, unknown> = untouched ? { ...was } : { ...was, label: value.label };
    // Only the plain word true is a yes. Anything else that was written there is not carried along as one.
    if (value.takesOver) out.takesOver = true;
    else delete out.takesOver;
    accounts[name] = out;
  }
  const profiles = bare<unknown>();
  for (const [harness, byName] of Object.entries(plain(raw.profiles))) {
    const kept = bare<unknown>();
    for (const [name, value] of Object.entries(plain(byName))) if (!used.has(`p/${harness}/${name}`)) kept[name] = value;
    if (Object.keys(kept).length > 0 || !ACCOUNT_HARNESSES[harness]) profiles[harness] = ACCOUNT_HARNESSES[harness] ? kept : byName;
  }
  for (const [harness, byName] of Object.entries(note.profiles)) {
    const out = Object.assign(bare<unknown>(), plain(profiles[harness]));
    for (const [name, value] of Object.entries(byName)) {
      const was = plain(plain(plain(raw.profiles)[harness])[name]);
      // What was recorded and could not be used stays as it was, until an adopt records a number in its place.
      const identity = unusable.has(value) && value.identity === null ? was.identity : value.identity;
      out[name] = { ...was, home: value.home, identity };
    }
    if (Object.keys(out).length > 0) profiles[harness] = out;
  }
  return { ...raw, version: 1, accounts, profiles };
}

/** Where the note really is: a note that is a link, as in a folder of settings kept elsewhere, is written where it points. */
function notePath(env: NodeJS.ProcessEnv): string {
  const named = getAccountsPath(env);
  if (!isLink(named)) return named;
  try {
    return realpathSync(named);
  } catch {
    throw new Error(`${named} is a link to a place that is not there. Nothing was changed.`);
  }
}

function writeAccounts(note: AccountsNote, env: NodeJS.ProcessEnv): void {
  mkdirSync(dirname(getAccountsPath(env)), { recursive: true, mode: 0o700 });
  const path = notePath(env);
  const odd = asRead.get(note)?.unwritable;
  if (odd) throw new Error(`"${odd}" in ${path} is not in a form this version can change. Mend it by hand; nothing was changed.`);
  // Somebody who made the note read-only meant it. A new file in its place would be writable again.
  if (existsSync(path)) {
    try {
      accessSync(path, constants.W_OK);
    } catch {
      throw new Error(`${path} may not be written. Nothing was changed.`);
    }
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(forWriting(note), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

function statTime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One change to the note at a time. Two commands that each read, change and write would otherwise lose one of
 * the two changes and both say they succeeded.
 *
 * The lock is a folder beside the note itself, wherever a link to it is. It names its owner. It is taken from an
 * owner only when that program is gone, and given back only by the one that holds it. Every way of waiting ends
 * after five seconds with words, never in a loop.
 */
function changing<T>(env: NodeJS.ProcessEnv, change: () => T): T {
  mkdirSync(dirname(getAccountsPath(env)), { recursive: true, mode: 0o700 });
  const lock = `${notePath(env)}.lock`;
  const owner = join(lock, "owner");
  const mine = `${process.pid}:${randomBytes(6).toString("hex")}`;
  const patience = Date.now() + 5000;
  const holder = (): string | null => {
    try {
      return readFileSync(owner, "utf8").trim();
    } catch {
      return null;
    }
  };
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(owner, mine, { mode: 0o600 });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Anything but "somebody holds it" will not get better by waiting: a folder that can't be written, a full disk.
      if (code !== "EEXIST") throw new Error(`The account names can't be changed here (${code ?? "no reason given"}): ${dirname(lock)}. Nothing was changed.`);
      const held = holder();
      const pid = Number(held?.split(":")[0]);
      // When this lock was made: read once, and what tells this lock from the next one at the same place.
      const made = statTime(lock);
      const age = made ? Date.now() - made : 0;
      // Left behind by a command that was stopped: its program is gone, or it never got to write its name.
      const abandoned = held ? Number.isInteger(pid) && pid > 0 && !alive(pid) : age > 10_000;
      if (abandoned) {
        // The right to remove this one abandoned lock is taken first, by making a folder named after it, which
        // only one waiter can. Whoever comes second finds that name taken and removes nothing: so a lock somebody
        // has just taken over is never removed by another waiter. The small folder stays.
        const tag = (held ?? `nobody-${Math.round(made)}`).replace(/[^A-Za-z0-9-]/g, "-");
        let won = false;
        try {
          mkdirSync(`${lock}.taken-${tag}`);
          won = true;
        } catch {
          // Somebody else has that right. Tried again below like any other wait.
        }
        // Still the one that was looked at? Its owner may have finished and another command taken the place.
        if (won && holder() === held && statTime(lock) === made) rmSync(lock, { recursive: true, force: true });
      }
      if (Date.now() > patience) {
        throw new Error(`Another rex-agents account command is still changing the names. Nothing was changed. Try again. If none is running, remove ${lock}`);
      }
      if (!abandoned) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return change();
  } finally {
    if (holder() === mine) rmSync(lock, { recursive: true, force: true });
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    // Only an ordinary file is a sign-in. Reading anything else could wait for ever.
    if (!statSync(path).isFile()) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A provider's number, when it looks like one. A file that holds an address or a key in its place gives nothing. */
function text(value: unknown): string | null {
  return goodIdentity(value) ? value : null;
}

/** A link in place of a folder or a file could be pointed elsewhere after it was checked. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Who is signed in there, as the number the provider gives the account. These files also hold the keys to the
 * account: only that number leaves this function. `unknown` says that somebody may be signed in and it can't be
 * told who: a link where the file belongs, a file that can't be understood, a number that doesn't look like one.
 * That is not the same as nobody being signed in.
 */
function readSignIn(harness: string, home: string, usual: boolean): SignIn {
  const nobody: SignIn = { identity: null, unknown: false, keyed: false };
  const cantTell: SignIn = { identity: null, unknown: true, keyed: false };
  const keyed: SignIn = { identity: null, unknown: false, keyed: true };
  const reach = (path: string): "there" | "absent" | "shut" => {
    try {
      accessSync(path, constants.R_OK);
      return "there";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "shut";
    }
  };
  const numbered = (value: unknown): SignIn => {
    const identity = text(value);
    return { identity, unknown: identity === null, keyed: false };
  };
  const empty = (value: unknown): boolean => value === undefined || value === null || value === "";

  if (harness === "codex") {
    // One file. It says how Codex signs in (`auth_mode`), and for a ChatGPT sign-in which workspace.
    const file = join(home, "auth.json");
    // A link in an account's own folder could point at another account's sign-in. The usual places may be links.
    if (!usual && isLink(file)) return cantTell;
    const there = reach(file);
    if (there === "shut") return cantTell;
    // Not there is nobody in this file. (Codex can keep a sign-in in the system's keyring instead. That can't be
    // read here, so a recorded account in that state is not started unless somebody says "as it is".)
    if (there === "absent") return nobody;
    const parsed = readJson(file);
    if (!parsed) return cantTell;
    const mode = typeof parsed.auth_mode === "string" ? parsed.auth_mode.toLowerCase() : null;
    const tokens = parsed.tokens as Record<string, unknown> | null | undefined;
    const hasKey = typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.length > 0;
    // With a mode, the mode decides: a ChatGPT sign-in uses its tokens also when a key is stored beside them.
    if (mode === "chatgpt") return empty(tokens?.account_id) ? cantTell : numbered(tokens?.account_id);
    // A key, a personal access token, another provider: a way in that says no number.
    if (mode !== null) return keyed;
    if (hasKey) return keyed;
    if (empty(tokens?.account_id)) return tokens ? keyed : nobody;
    return numbered(tokens?.account_id);
  }

  if (harness === "claude") {
    // Two files. One says who signed in. In its usual place Claude keeps it beside its folder, not in it. The
    // other holds the credential itself (on a Mac that is in the keychain, and there is no such file).
    // An older file inside the folder says it instead, when it is there and not empty.
    const older = join(home, ".config.json");
    let legacy = false;
    try {
      legacy = statSync(older).size > 0;
    } catch {
      legacy = false;
    }
    const file = legacy ? older : usual ? join(dirname(home), ".claude.json") : join(home, ".claude.json");
    const credential = join(home, ".credentials.json");
    if (!usual && (isLink(file) || isLink(credential) || isLink(older))) return cantTell;
    // The usual folder has one credential and can have two files that say whose it is: the one beside it, and
    // one inside it from a time the variable named this folder. When they name two accounts, nobody can tell.
    if (usual && !legacy) {
      const inner = readJson(join(home, ".claude.json"))?.oauthAccount as Record<string, unknown> | null | undefined;
      const outer = readJson(file)?.oauthAccount as Record<string, unknown> | null | undefined;
      const [a, b] = [inner?.organizationUuid ?? inner?.accountUuid, outer?.organizationUuid ?? outer?.accountUuid];
      if (!empty(a) && !empty(b) && a !== b) return cantTell;
    }
    const said = reach(file);
    const held = reach(credential);
    if (said === "shut" || held === "shut") return cantTell;
    // The credentials file also keeps other things. Only a Claude sign-in in it counts as one.
    let signedIn = false;
    if (held === "there") {
      const parsed = readJson(credential);
      if (!parsed) return cantTell;
      signedIn = Object.hasOwn(parsed, "claudeAiOauth");
    }
    if (said === "absent") return signedIn ? keyed : nobody;
    const parsed = readJson(file);
    if (!parsed) return cantTell;
    const who = parsed.oauthAccount as Record<string, unknown> | null | undefined;
    const number = who?.organizationUuid ?? who?.accountUuid;
    // A key kept in that file is used in place of the sign-in beside it: then the number says nothing.
    if (!empty(parsed.primaryApiKey)) return empty(number) ? keyed : cantTell;
    if (empty(number)) return signedIn || (who !== undefined && who !== null) ? keyed : nobody;
    return numbered(number);
  }
  return nobody;
}

/** `keyed`: there is a way to sign in that says no number, such as a key. `unknown`: it can't be told who. */
interface SignIn {
  identity: string | null;
  unknown: boolean;
  keyed: boolean;
}

export function signedInIdentity(harness: string, home: string, usual: boolean): string | null {
  return readSignIn(harness, home, usual).identity;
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
  if (!name || !goodName(name)) {
    throw new Error("An account name is 1 to 32 lowercase letters, digits or dashes, and nothing shaped like a key. For example: personal");
  }
  return name;
}

/**
 * Whether a shell and a profile that name the same folder also mean the same sign-in. Claude keeps its sign-in
 * beside its usual folder, and inside the folder once the variable names one. So the usual account is the shell
 * without the variable, and a profile that names a folder by its path is the shell with it, also for the usual folder.
 */
/** A folder by the place it really is, so that reaching it through a link doesn't make it another one. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function sameSignIn(known: AccountHarness, profile: AccountProfile, told: boolean): boolean {
  return !known.beside || (profile.home === null) === !told;
}

function profileHome(harness: string, profile: AccountProfile, env: NodeJS.ProcessEnv): { home: string; usual: boolean } {
  return profile.home === null ? { home: usualHome(harness, env), usual: true } : { home: resolve(profile.home), usual: false };
}

function stateOf(harness: string, profile: AccountProfile, note: AccountsNote, env: NodeJS.ProcessEnv): { state: SignInState; signedInAs: string | null } {
  const { home, usual } = profileHome(harness, profile, env);
  if (!ACCOUNT_HARNESSES[harness]!.checks) return { state: "unchecked", signedInAs: null };
  if (unusable.has(profile) || (!usual && isLink(home))) return { state: "unknown", signedInAs: null };
  // Something that is there under the folder's name and is not a folder: nobody can be signed in to that.
  if (existsSync(home) && !statSync(home).isDirectory()) return { state: "unknown", signedInAs: null };
  const read = readSignIn(harness, home, usual);
  if (read.unknown) return { state: "unknown", signedInAs: null };
  const now = read.identity;
  // A recorded account whose folder now holds a way to sign in that says no number: a key, or a credential
  // without its record. Whose it is can't be told, and that is not "nobody".
  if (!now && read.keyed && profile.identity) return { state: "unknown", signedInAs: null };
  if (!now) return { state: "signed_out", signedInAs: null };
  // A sign-in that already has another name is that account, whatever this folder was meant for.
  const other = Object.entries(note.profiles[harness] ?? {}).find(([, p]) => p !== profile && p.identity === now)?.[0] ?? null;
  // Two names that hold the same number, as after an edit by hand: which plan either means can't be told.
  if (profile.identity === now) return other ? { state: "unknown", signedInAs: other } : { state: "ok", signedInAs: null };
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
export function whichAccounts(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): WhichRow[] {
  const note = readAccounts(env);
  return Object.entries(ACCOUNT_HARNESSES).map(([harness, known]) => {
    const told = env[known.variable]?.trim();
    const home = told ? resolve(told) : usualHome(harness, env);
    // With the variable set, Claude reads the sign-in inside the folder, not the one beside it: another place
    // than the usual account, also when the variable names the usual folder.
    const at = findProfile(harness, note, env);
    const overriddenBy = accountOverrides(harness, env);
    // For the folder this is asked from: a project's own settings there decide what a peer started here does.
    const [pane, headless] = [decideLaunch(harness, { how: "pane", cwd }, env), decideLaunch(harness, { how: "headless", cwd }, env)];
    const peers = {
      pane: pane.kind,
      headless: headless.kind,
      why: pane.kind === "refused" ? pane.reason : headless.kind === "refused" ? headless.reason : null,
      keys: headless.kind === "key" ? headless.keys : [],
    };
    if (!at.name) {
      // A folder without a name can still hold a sign-in that has one. Then that is the plan in use here.
      const here = known.checks ? readSignIn(harness, home, !told).identity : null;
      const signedInAs = here ? (Object.entries(note.profiles[harness] ?? {}).find(([, profile]) => profile.identity === here)?.[0] ?? null) : null;
      return { harness, account: null, label: null, home, state: "unnamed" as const, signedInAs, overriddenBy, peers };
    }
    const account = at.name;
    const profile = note.profiles[harness]![account]!;
    return { harness, account, label: note.accounts[account]?.label ?? account, home, ...stateOf(harness, profile, note, env), overriddenBy, peers };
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
  begun.delete(env);
  return changing(env, () => addAccountNow(nameIn, opts, env));
}

function addAccountNow(nameIn: string | undefined, opts: AddAccountOptions, env: NodeJS.ProcessEnv): ProfileRow[] {
  const name = checkName(nameIn);
  const harnesses = (opts.harnesses?.length ? opts.harnesses : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
  const note = readAccounts(env);
  // A label that was given changes it. Otherwise the one it has stays.
  // The note has to be one this version can write, before a folder is made for an account it could not record.
  const odd = asRead.get(note)?.unwritable;
  if (odd) throw new Error(`"${odd}" in ${getAccountsPath(env)} is not in a form this version can change. Mend it by hand; nothing was changed.`);
  // A name can be longer than a label may be. The label it gets by itself is cut to fit.
  const label = (opts.label ?? note.accounts[name]?.label ?? (name[0]!.toUpperCase() + name.slice(1)).slice(0, 24)).trim();
  if (!goodLabel(label)) {
    throw new Error("A label is 1 to 24 characters and never an address. It is what shows on screens that get shared.");
  }
  // Only what this call makes is recorded. A folder that already has this name keeps the sign-in that was
  // recorded for it: somebody else signed in there since is a matter for `adopt`, which says so.
  if (!note.accounts[name] && Object.hasOwn(plain(asRead.get(note)?.raw.accounts), name)) {
    throw new Error(`The note already has something under the name "${name}" that this version doesn't understand. Mend or remove it by hand in ${getAccountsPath(env)}; nothing was changed.`);
  }
  const made: string[] = [];
  const raw = plain(asRead.get(note)?.raw.profiles);
  // Every folder is looked at before one is made: "nothing was changed" has to be true when it is said.
  for (const harness of harnesses) {
    if (!note.profiles[harness]?.[name] && Object.hasOwn(plain(raw[harness]), name)) {
      throw new Error(`The note already has a ${harness} entry for "${name}" that this version doesn't understand. Mend or remove it by hand in ${getAccountsPath(env)}; nothing was changed.`);
    }
  }
  if (!opts.usual) {
    for (const harness of harnesses) {
      if (note.profiles[harness]?.[name]) continue;
      const home = getAccountHome(harness, name, env);
      if (isLink(home)) throw new Error(`${home} is a link, not a folder. Nothing was changed. An account keeps its sign-in in a folder of its own.`);
      if (existsSync(home) && !statSync(home).isDirectory()) throw new Error(`${home} is there and is not a folder. Nothing was changed.`);
    }
  }
  // All of it or none of it: a folder made for one harness is taken away again when the next one can't be made.
  const created: string[] = [];
  const hubMade: string[] = [];
  const begunIn: string[] = [];
  const seededIn = new Set<string>();
  try {
    for (const harness of harnesses) {
      const profiles = (note.profiles[harness] ??= bare());
      // The note has something for this name and harness that was not understood: a record without its account,
      // a folder that is not a path. Adding over it would throw away what somebody wrote there.
      if (!profiles[name] && Object.hasOwn(plain(raw[harness]), name)) {
        throw new Error(`The note already has a ${harness} entry for "${name}" that this version doesn't understand. Mend or remove it by hand in ${getAccountsPath(env)}; nothing was changed.`);
      }
      if (profiles[name]) {
        if (opts.usual && profiles[name]!.home !== null) {
          throw new Error(`"${name}" already has a ${harness} folder of its own, so --usual can't name the usual one too. Nothing was changed.`);
        }
        continue;
      }
      if (opts.usual) {
        const taken = Object.entries(profiles).find(([, profile]) => profile.home === null)?.[0];
        if (taken) throw new Error(`The usual ${harness} folder is already named "${taken}". Remove that first, or leave out --usual.`);
        // Naming what is signed in names nothing where nobody is: somebody who uses that harness with a key
        // would have every launch held to a sign-in that isn't there.
        const there = ACCOUNT_HARNESSES[harness]!.checks ? readSignIn(harness, usualHome(harness, env), true) : null;
        if (there?.unknown) {
          throw new Error(`Can't tell who is signed in to ${harness} in its usual folder: its sign-in can't be read. Nothing was changed.`);
        }
        const nobody = there !== null && !there.identity;
        if (nobody && !opts.harnesses?.length) continue;
        profiles[name] = { home: null, identity: null };
        made.push(harness);
      } else {
        const home = getAccountHome(harness, name, env);
        if (isLink(home)) throw new Error(`${home} is a link, not a folder. Nothing was changed. An account keeps its sign-in in a folder of its own.`);
        // A folder that is already there is somebody's: it is used as it is, and whoever is signed in there is
        // recorded only by `adopt`.
        const fresh = !existsSync(home);
        if (!fresh && !statSync(home).isDirectory()) throw new Error(`${home} is there and is not a folder. Nothing was changed.`);
        if (fresh) {
          mkdirSync(home, { recursive: true, mode: 0o700 });
          created.push(home);
        }
        profiles[name] = { home, identity: null };
        if (fresh) made.push(harness);
        // A new folder starts with the usual one's settings, skills and conversations. So does one that was
        // there and is empty. A folder with something in it is somebody's: `account share` links it when they ask.
        if (fresh || readdirSync(home).length === 0) {
          begunIn.push(home);
          const had = existsSync(join(home, ".claude.json"));
          hubMade.push(...begin(harness, home, env));
          if (!had && existsSync(join(home, ".claude.json"))) seededIn.add(home);
        }
      }
    }
    if (opts.usual && !opts.harnesses?.length && !note.accounts[name] && !made.some((harness) => ACCOUNT_HARNESSES[harness]!.checks)) {
      throw new Error("Nobody is signed in to Claude or Codex in the usual folders, so there is nothing to name. Sign in first, or name one harness with --harness.");
    }
    // Asking again, as for another label, takes nothing back that the person allowed.
    note.accounts[name] = { label, ...(note.accounts[name]?.takesOver ? { takesOver: true as const } : {}) };
    recordIdentities(note, name, opts.usual ? made : [], env);
    writeAccounts(note, env);
  } catch (err) {
    // Only what this command put there is taken away: links, its record, the note it copied. Anything else that
    // is in a folder by now is somebody's, and the folder stays with it.
    for (const dir of begunIn.reverse()) {
      try {
        for (const entry of readdirSync(dir)) {
          const path = join(dir, entry);
          if (lstatSync(path).isSymbolicLink() || entry.startsWith(".rex-agents-shared.json") || (entry === ".claude.json" && seededIn.has(dir))) rmSync(path, { recursive: true, force: true });
        }
      } catch {
        // Gone already.
      }
    }
    for (const dir of created.reverse()) {
      try {
        rmdirSync(dir);
      } catch {
        // Something is in it by now.
      }
    }
    // Folders made in the usual folder for the links to lead to: taken away again where they are still empty.
    for (const dir of hubMade.reverse()) {
      try {
        rmdirSync(dir);
      } catch {
        // Something is in it by now, or it is gone.
      }
    }
    const said = err instanceof Error ? err.message : String(err);
    if (/nothing was changed/i.test(said)) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    const path = (err as NodeJS.ErrnoException).path;
    const why = code === "EACCES" || code === "EPERM" || code === "EROFS" ? `${path ?? "a folder it needs"} may not be written` : said;
    throw new Error(`"${name}" could not be added: ${why}. What this command had made was taken away again. Nothing was changed.`);
  }
  return listProfiles(env).filter((row) => row.account === name);
}

/** What an account's folder got when it was made, for the screen that made it. Never a reason for `add` to fail. */
const begun = new WeakMap<NodeJS.ProcessEnv, { harness: string; seeded: Seeded | null }[]>();

function begin(harness: string, home: string, env: NodeJS.ProcessEnv): string[] {
  let made: string[] = [];
  try {
    made = shareFolder(harness, usualHome(harness, env), home).hubMade;
    if (harness === "claude") {
      const seeded = seedClaudeNote(join(env.HOME?.trim() || homedir(), ".claude.json"), join(home, ".claude.json"));
      begun.set(env, [...(begun.get(env) ?? []), { harness, seeded }]);
    }
  } catch (err) {
    process.stderr.write(`rex-agents: ${harness} for this account could not be given all it shares: ${err instanceof Error ? err.message : String(err)}. See: rex-agents account share\n`);
  }
  return made;
}

/** What the last `addAccount` with this environment brought along from the usual folders. */
export function broughtAlong(env: NodeJS.ProcessEnv = process.env): { harness: string; seeded: Seeded | null }[] {
  return begun.get(env) ?? [];
}

/** Says whether an agent may move its own work to this account without asking. Only a person's command sets it. */
export function setTakesOver(nameIn: string | undefined, on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  // Asked before anything is made: a refusal leaves no folder behind.
  if (!readAccounts(env).accounts[checkName(nameIn)]) throw new Error(`No account named "${checkName(nameIn)}". Nothing was changed.`);
  changing(env, () => {
    const name = checkName(nameIn);
    const note = readAccounts(env);
    if (!note.accounts[name]) throw new Error(`No account named "${name}". Nothing was changed.`);
    if (on) note.accounts[name]!.takesOver = true;
    else delete note.accounts[name]!.takesOver;
    writeAccounts(note, env);
  });
}

export interface AccountOption {
  harness: string;
  account: string;
  label: string;
  /** The account this shell, and what it starts, is on now. */
  here: boolean;
  /** Its recorded sign-in is the one in its folder: a peer or a move may start there. */
  ready: boolean;
  /** Why not, in words. */
  why: string | null;
  /** It reaches the usual folder's conversations, so a conversation can move there. */
  sharesConversations: boolean;
  /** The person allowed agents to move their own work there without asking. */
  takesOver: boolean;
}

export interface UnnamedSignIn {
  harness: string;
  folder: string;
  /** The usual folder of the harness, or a folder of its own that has no name in the note. */
  usual: boolean;
}

/**
 * What can be used on this machine right now, read fresh each time: every named account per harness with whether
 * a start there would be allowed, and sign-ins that are there and have no name yet. Nothing is kept from an
 * earlier call, so an account that was added, signed out or removed a moment ago is as it is now.
 */
export function accountOptions(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): { accounts: AccountOption[]; unnamed: UnnamedSignIn[] } {
  const note = readAccounts(env);
  const accounts: AccountOption[] = [];
  const unnamed: UnnamedSignIn[] = [];
  for (const [harness, known] of Object.entries(ACCOUNT_HARNESSES)) {
    const here = findProfile(harness, note, env).name;
    const hub = usualHome(harness, env);
    for (const [account, profile] of Object.entries(note.profiles[harness] ?? {})) {
      if (!note.accounts[account]) continue;
      // Asked for the folder this is asked from: a project's own settings there count like the account's.
      const decision = decideLaunch(harness, { account, how: "pane", cwd }, env);
      const { home } = profileHome(harness, profile, env);
      accounts.push({
        harness,
        account,
        label: note.accounts[account]!.label,
        here: here === account,
        ready: decision.kind === "proven" && decision.launch.checked,
        why: decision.kind === "refused" ? decision.reason.split("\n")[0]!.replace(/ Nothing was started\./, "") : decision.kind === "proven" && !decision.launch.checked ? "who is signed in there can't be checked" : null,
        sharesConversations: sharesConversations(harness, hub, home),
        takesOver: note.accounts[account]!.takesOver === true,
      });
    }
    if (!known.checks) continue;
    // A sign-in that is there and has no name: the usual folder, and folders where accounts are kept.
    const named = new Set(Object.values(note.profiles[harness] ?? {}).map((profile) => real(profileHome(harness, profile, env).home)));
    const candidates: { folder: string; usual: boolean }[] = [{ folder: hub, usual: true }];
    try {
      const kept = dirname(getAccountHome(harness, "x", env));
      for (const name of readdirSync(kept)) candidates.push({ folder: join(kept, name), usual: false });
    } catch {
      // No folder of accounts yet.
    }
    for (const one of candidates) {
      if (named.has(real(one.folder)) || isLink(one.folder)) continue;
      let identity: string | null = null;
      try {
        identity = readSignIn(harness, one.folder, one.usual).identity;
      } catch {
        identity = null;
      }
      // The sign-in of an account that has a name, found in another folder, is that account's, not one without a name.
      if (identity && !Object.values(note.profiles[harness] ?? {}).some((profile) => profile.identity === identity)) unnamed.push({ harness, ...one });
    }
  }
  return { accounts, unnamed };
}

/** What each folder of an account shares with the usual one. With `mend`, links are made (again) where that loses nothing. */
export function shareAccount(
  nameIn: string | undefined,
  harnessesIn: readonly string[] | undefined,
  opts: { dry?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): (ShareReport & { account: string; mended: string[]; differs: string[]; usual: boolean })[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  if (!note.accounts[name]) throw new Error(`No account named "${name}".`);
  const harnesses = (harnessesIn?.length ? harnessesIn : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
  const rows = [];
  // Every folder is looked at before one is changed: "nothing was changed" has to be true when it is said.
  for (const harness of harnesses) {
    const profile = note.profiles[harness]?.[name];
    if (!profile || profile.home === null) continue;
    const { home } = profileHome(harness, profile, env);
    if (isLink(home)) throw new Error(`The ${harness} folder of "${name}" is a link, not a folder: ${home}. Nothing was changed.`);
    if (!(existsSync(home) && statSync(home).isDirectory())) {
      throw new Error(`The ${harness} folder of "${name}" is ${existsSync(home) ? "not a folder" : "not there"}: ${home}. Nothing was changed.`);
    }
  }
  for (const harness of harnesses) {
    const profile = note.profiles[harness]?.[name];
    if (!profile) continue;
    const hub = usualHome(harness, env);
    const { home, usual } = profileHome(harness, profile, env);
    const mended = usual || opts.dry ? { mended: [], differs: [] } : mendShare(harness, hub, home);
    const report = shareFolder(harness, hub, home, { dry: opts.dry });
    rows.push({ ...report, account: name, usual, mended: mended.mended, differs: mended.differs });
  }
  return rows;
}

/**
 * Before a start in an account's own folder: link what the usual folder got since. Said beside the answer when a
 * link was written over. Never a reason for a launch to fail.
 */
function topUp(launch: AccountLaunch, env: NodeJS.ProcessEnv): void {
  if (launch.home === null) return;
  try {
    const report = shareFolder(launch.harness, usualHome(launch.harness, env), launch.home);
    if (report.diverged.length > 0) {
      process.stderr.write(
        `rex-agents: ${launch.harness} for "${launch.account}" no longer shares ${report.diverged.join(", ")}: something wrote a file of its own over the link. See: rex-agents account share ${launch.account}\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`rex-agents: could not link what ${launch.harness} for "${launch.account}" shares: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Writes down who is signed in in an account's folders now. Refuses a sign-in that already has another name. */
function recordIdentities(note: AccountsNote, name: string, harnesses: readonly string[], env: NodeJS.ProcessEnv): void {
  for (const harness of harnesses) {
    const profile = note.profiles[harness]?.[name];
    if (!profile || !ACCOUNT_HARNESSES[harness]!.checks) continue;
    const { home, usual } = profileHome(harness, profile, env);
    if (!usual && isLink(home)) throw new Error(`The ${harness} folder of "${name}" is a link, not a folder: ${home}. Nothing was recorded.`);
    const read = readSignIn(harness, home, usual);
    if (read.unknown) throw new Error(`Can't tell who is signed in to ${harness} for "${name}": its sign-in is a link or can't be understood. Nothing was recorded.`);
    const now = read.identity;
    if (!now) continue;
    const understood = Object.entries(note.profiles[harness] ?? {}).find(([account, p]) => account !== name && p.identity === now)?.[0];
    // Also an entry that was not understood can hold this number: a second name for it would hide the first.
    const written = Object.entries(plain(plain(asRead.get(note)?.raw.profiles)[harness])).find(([account, p]) => account !== name && plain(p).identity === now)?.[0];
    const other = understood ?? (written !== undefined ? (goodName(written) ? written : "another entry of the note") : undefined);
    if (other) {
      throw new Error(
        `The ${harness} sign-in in ${home} is the one named "${other}". ` +
          `Two names for one sign-in would hide which plan is used. Sign in there with the other account, then run this again.`,
      );
    }
    // The person allowed a take-over by the sign-in that was there then. Another one under this name has to be
    // allowed again.
    // The same for a sign-in on a harness that had none when the word was given: it was not part of it.
    if (profile.identity !== now && note.accounts[name]) delete note.accounts[name]!.takesOver;
    profile.identity = now;
    unusable.delete(profile);
  }
}

/** After signing in: records who is signed in in this account's folders. */
export function adoptAccount(nameIn: string | undefined, harnessesIn: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env): ProfileRow[] {
  return changing(env, () => {
    const name = checkName(nameIn);
    const note = readAccounts(env);
    if (!note.accounts[name]) throw new Error(`No account named "${name}". Add it with: rex-agents account add ${name}`);
    const harnesses = (harnessesIn?.length ? harnessesIn : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
    recordIdentities(note, name, harnesses, env);
    writeAccounts(note, env);
    return listProfiles(env).filter((row) => row.account === name && harnesses.includes(row.harness));
  });
}

/** Forgets a name. The folder and its sign-in stay where they are. */
export function removeAccount(nameIn: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  return changing(env, () => removeAccountNow(nameIn, env));
}

function removeAccountNow(nameIn: string | undefined, env: NodeJS.ProcessEnv): string[] {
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
  /** Whether the sign-in was compared with the recorded one. Not for Pi, and not for a start "as it is". */
  checked: boolean;
  /** The provider's number that was found there and matched. Kept with a peer, to see later whether it changed. */
  identity: string | null;
  variable: string;
  /** The folder to start in. `null`: the usual one, so the variable must be unset. */
  home: string | null;
  /** That folder as a whole path, also for the usual one: what a running peer is held to later. */
  folder: string;
  /** The person asked to start there as it is, whoever is signed in. */
  asIs?: boolean;
  /** For the usual folder: the home folder it is the usual folder of. A pane is told, so it is not the Rex server's. */
  userHome?: string;
}

/**
 * What a new peer may do about accounts. Every launch asks `decideLaunch` and gets exactly one of these, and
 * only "refused" stops it. There is no answer that means both "nothing to say" and "can't tell".
 */
export type LaunchDecision =
  /** The note says nothing about this harness. The command and its environment stay as they always were. */
  | { kind: "not_in_use" }
  /** Accounts are in use, and the folder this shell is on is certainly none of them. A pane gets that folder. */
  | { kind: "unnamed"; prefix: string[]; variable: string; folder: string | null }
  /** The folder has one name and its sign-in is the recorded one. Start there, without keys. */
  | { kind: "proven"; launch: AccountLaunch }
  /** The person said to start in that account's folder as it is. Nothing was checked, and that is recorded. */
  | { kind: "as_is"; launch: AccountLaunch }
  /** A key that this harness really reads reaches this peer, so the sign-in in the folder is not what it uses. */
  | { kind: "key"; account: string; keys: string[] }
  /** Everything else, with the reason in words. */
  | { kind: "refused"; reason: string };

export interface LaunchAsk {
  /** The account that was named with `--account`. Without it, the one the shell is on. */
  account?: string;
  /** A pane inherits nothing from the caller. A peer without a pane gets the caller's environment. */
  how: "pane" | "headless";
  /** `--as-is`: start in the account's folder whoever is signed in there. */
  asIs?: boolean;
  /** The folder the peer starts in. A project's own settings there count like the account's. */
  cwd?: string;
}

/** Said after a refusal that `--as-is` would lift. A switch of the shell leaves it out: it has no such option. */
const AS_IS_HINT = "\nOr start there as it is, whoever is signed in: add --as-is";

/** The decision for one named account, however it came to be asked for: by name, or by the shell being on it. */
function assess(harness: string, name: string, note: AccountsNote, env: NodeJS.ProcessEnv, ask: LaunchAsk, byName: boolean): LaunchDecision {
  const known = ACCOUNT_HARNESSES[harness]!;
  const refused = (reason: string): LaunchDecision => ({ kind: "refused", reason });
  const profile = note.profiles[harness]?.[name];
  if (!note.accounts[name] || !profile) {
    const have = Object.keys(note.profiles[harness] ?? {});
    return refused(
      `No ${harness} account named "${name}". ` +
        (have.length ? `There ${have.length === 1 ? "is" : "are"}: ${have.join(", ")}.` : `Add one with: rex-agents account add ${name}`),
    );
  }
  const { home } = profileHome(harness, profile, env);
  const launch = (checked: boolean, asIs: boolean): AccountLaunch => ({
    account: name,
    label: note.accounts[name]!.label,
    harness,
    checked,
    identity: checked ? profile.identity : null,
    variable: known.variable,
    home: profile.home === null ? null : home,
    folder: home,
    ...(asIs ? { asIs: true } : {}),
    ...(profile.home === null ? { userHome: env.HOME?.trim() || homedir() } : {}),
  });
  if (profile.home !== null && isLink(home)) {
    return refused(`The ${harness} folder of "${name}" is a link, not a folder: ${home}. Nothing was started.`);
  }
  const shared = Object.entries(note.profiles[harness] ?? {}).find(([other, p]) => other !== name && real(profileHome(harness, p, env).home) === real(home) && (p.home === null) === (profile.home === null));
  if (shared) return refused(`"${name}" and "${shared[0]}" have the same ${harness} folder (${home}), so it can't be told which one is meant. Nothing was started.`);
  if (!known.checks) {
    // Where nobody can be checked, the folder at least has to be one.
    if (profile.home !== null) {
      let folder = false;
      try {
        accessSync(home, constants.R_OK | constants.X_OK);
        folder = statSync(home).isDirectory();
      } catch {
        folder = false;
      }
      if (!folder) return refused(`The ${harness} folder of "${name}" is not there, is not a folder or can't be opened: ${home}. Nothing was started.`);
    }
    return { kind: "proven", launch: launch(false, false) };
  }
  const { state, signedInAs } = stateOf(harness, profile, note, env);
  // Settings that name another credential reach every account, since settings are shared: also the ones this
  // start would link in. Then the sign-in in the folder is not what would be used, whatever it says. That never
  // lifts a refusal below: a sign-in that is somebody else's or can't be read stays refused, as it is or not.
  const inProject = ask.cwd ? projectSignInSettings(harness, ask.cwd, known.overrides) : [];
  const elsewhere = [...signInSettingsFor(harness, home, usualHome(harness, env), known.overrides), ...inProject];
  const settingsFile = harness === "codex" ? "config.toml" : "settings.json";
  const held = (): LaunchDecision =>
    refused(
      (elsewhere.includes(UNREADABLE)
        ? cantBeRead(harness, name, unreadableSettings(harness, home, usualHome(harness, env), known.overrides, ask.cwd)) + " Nothing was started."
        : inProject.length > 0
          ? `The project's own ${harness} settings in ${ask.cwd} name another credential (${inProject.filter((one) => one !== UNREADABLE).join(", ") || "they can't be read"}), so the sign-in of "${name}" is not what would be used there. Nothing was started.`
          : `The ${harness} settings of "${name}" name another credential (${elsewhere.join(", ")}), so its sign-in is not what would be used. Nothing was started. ` +
          `Take that out of ${settingsFile} in ${home}${profile.home === null ? "" : ` or ${usualHome(harness, env)}`}.`) + AS_IS_HINT,
    );
  // A key stands in for a sign-in only when nobody named the account (a named account is started without keys),
  // only where the key gets to the peer, and never where the screen says that nothing starts.
  const keys = byName || ask.how === "pane" ? [] : known.keys.filter((key) => Boolean(env[key]?.trim()));
  switch (state) {
    case "ok":
      if (elsewhere.length > 0) return ask.asIs ? { kind: "as_is", launch: launch(false, true) } : held();
      return { kind: "proven", launch: launch(true, false) };
    case "unknown":
      return refused(
        `Can't tell who is signed in to ${harness} for "${name}": its sign-in is a link or can't be understood. Nothing was started. Sign in there again: ${signInHint(harness, profile.home)}`,
      );
    case "other":
      // In a folder nobody recorded, another named sign-in is what a key in the shell is used instead of.
      if (!profile.identity && keys.length > 0) return { kind: "key", account: name, keys };
      return refused(
        `${harness} for "${name}" is signed in as ${signedInAs ? `"${signedInAs}"` : "an account without a name"}, not as the one recorded. ` +
          // A sign-in that already has a name can't be given a second one, so adopting is no way out of that.
          `Nothing was started. Sign in there with the right account${signedInAs ? "." : `, or record this one: rex-agents account adopt ${name} ${harness}`}`,
      );
    case "signed_out":
    case "unrecorded":
      // "As it is" was said in so many words, so it is not a key that decides.
      if (ask.asIs) return { kind: "as_is", launch: launch(false, true) };
      if (elsewhere.length > 0) return held();
      if (keys.length > 0) return { kind: "key", account: name, keys };
      return refused(
        (state === "signed_out"
          ? `Nobody is signed in to ${harness} for "${name}". Sign in once: ${signInHint(harness, profile.home)}`
          : `"${name}" has a ${harness} sign-in that was never recorded. Check it is the right one, then: rex-agents account adopt ${name} ${harness}`) + AS_IS_HINT,
      );
    default:
      return refused(`Can't tell who is signed in to ${harness} for "${name}". Nothing was started.`);
  }
}

/** Says which settings file can't be read: the account's own, the usual folder's, the machine's or the project's. */
function cantBeRead(harness: string, account: string, files: readonly string[]): string {
  const which = files.length === 0 ? `The ${harness} settings of "${account}" can't be read` : `${files.length === 1 ? "This settings file" : "These settings files"} can't be read: ${files.join(", ")}`;
  return `${which}. So it can't be told whether ${files.length === 1 ? "it names" : "they name"} another credential than the sign-in of "${account}". Mend ${files.length > 1 ? "those files" : "that file"}.`;
}

/**
 * The one place that decides what a new peer does about accounts. The screens, a switch of the shell, panes,
 * peers without a pane and fan-outs all ask here, from one reading of the note.
 */
export function decideLaunch(harness: string, ask: LaunchAsk, env: NodeJS.ProcessEnv = process.env): LaunchDecision {
  const refused = (reason: string): LaunchDecision => ({ kind: "refused", reason });
  const said = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const known = ACCOUNT_HARNESSES[harness];
  if (!known) {
    if (ask.account === undefined) return { kind: "not_in_use" };
    try {
      checkHarness(harness);
    } catch (err) {
      return refused(said(err));
    }
    return { kind: "not_in_use" };
  }
  let note: AccountsNote;
  try {
    // A note that is there and can't be read stops the launch with words: without it nobody knows which account
    // is which. No note at all reads as no names.
    note = readAccounts(env);
  } catch (err) {
    return refused(said(err));
  }
  if (ask.account !== undefined) {
    try {
      checkName(ask.account);
    } catch (err) {
      return refused(said(err));
    }
    return assess(harness, ask.account, note, env, ask, true);
  }
  // Somebody who never named an account for this harness is asked nothing, whatever their shell has set.
  const inUse = Object.keys(note.profiles[harness] ?? {}).length > 0 || murky(note, harness);
  if (!inUse) return { kind: "not_in_use" };
  const at = findProfile(harness, note, env);
  if (at.name) return assess(harness, at.name, note, env, ask, false);
  // No name for this folder. That is "certainly none of them" only when no two names lead to this one place and
  // everything the note says about this harness was understood. Otherwise nobody can tell.
  // "As it is" lifts neither: it stands for a sign-in nobody proved, not for a folder nobody can place.
  if (at.ambiguous) return refused(`Two ${harness} accounts lead to the folder this shell is on (${at.home}), so it can't be told which one is meant. Nothing was started.`);
  if (murky(note, harness)) {
    return refused(
      `The note says something about ${harness} that this version doesn't understand, so it can't be told which account this shell is on. ` +
        `See: rex-agents account list. Nothing was started.`,
    );
  }
  const told = env[known.variable]?.trim();
  // The folder as a whole path: a peer may start in another directory, where a relative one means another place.
  const folder = told ? resolve(told) : null;
  return { kind: "unnamed", folder, variable: known.variable, prefix: folder ? ["/usr/bin/env", `${known.variable}=${folder}`] : ["/usr/bin/env", "-u", known.variable] };
}

/**
 * What a launch on this account needs, when the account was named. Refuses unless the sign-in in its folder is
 * the recorded one: starting there would spend another plan than the one that was named.
 */
export function resolveAccountLaunch(
  harness: string,
  nameIn: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  /** The note as it was already read for this launch, so the name and the folder come from one reading. */
  read?: AccountsNote,
): AccountLaunch {
  const name = checkName(nameIn);
  checkHarness(harness);
  const decision = assess(harness, name, read ?? readAccounts(env), env, { how: "headless" }, true);
  if (decision.kind === "proven") return decision.launch;
  throw new Error(decision.kind === "refused" ? decision.reason : `"${name}" can't be started on ${harness}.`);
}

/** What a running peer was started with, as it is kept beside its pane. */
export interface StartedWith {
  /** The folder the peer was started in. A project's own settings there count at every prompt. */
  cwd?: string;
  account: string;
  /** The folder as a whole path, also when it was the usual one. */
  folder: string;
  usual: boolean;
  identity: string | null;
  /** Nobody checked the sign-in at the start (Pi, or a start "as it is"), so there is nothing to compare with. */
  unchecked: boolean;
}

/**
 * Before a prompt goes to a peer that was started on a named account: is the sign-in that was checked when it
 * started still the one in its folder? The peer is held to the folder and the number it was started with, not to
 * what its account's name means today: a name can be forgotten or given to another folder while the peer runs.
 */
export function recheckAccount(harness: string, started: StartedWith | null | undefined, env: NodeJS.ProcessEnv = process.env): void {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !known.checks || !started || started.unchecked) return;
  if (!started.identity) {
    throw new Error(`The record of this peer names the account "${started.account}" and not the sign-in that was checked, so it can't be told whether it changed. Nothing was sent. Start a new peer.`);
  }
  const now = readSignIn(harness, started.folder, started.usual);
  if (!now.unknown && now.identity === started.identity) {
    // The same sign-in, and settings that name another credential since: then it is not what the peer uses.
    const elsewhere = [...signInSettingsFor(harness, started.folder, usualHome(harness, env), known.overrides), ...(started.cwd ? projectSignInSettings(harness, started.cwd, known.overrides) : [])];
    if (elsewhere.length === 0) return;
    throw new Error(
      elsewhere.includes(UNREADABLE)
        ? cantBeRead(harness, started.account, unreadableSettings(harness, started.folder, usualHome(harness, env), known.overrides, started.cwd)) + " Nothing was sent."
        : `The ${harness} settings of "${started.account}" name another credential now (${elsewhere.join(", ")}), so its sign-in is not what this peer would use. Nothing was sent.`,
    );
  }
  throw new Error(
    `${harness} for "${started.account}" is ${now.identity ? "signed in as somebody else than when this peer started" : "no longer signed in"}. ` +
      `Nothing was sent. Sign in there with the right account, or start a new peer.`,
  );
}

/**
 * The environment for a harness started on that account. A key or token the caller's shell carries would be
 * used instead of the account's sign-in, so none of them goes along.
 */
export function applyAccountLaunch(launch: AccountLaunch, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  if (launch.home === null) delete next[launch.variable];
  else next[launch.variable] = launch.home;
  for (const name of stripped(launch.harness, env)) delete next[name];
  return next;
}

/**
 * The named account this environment starts a harness on, when its folder is a named one. A shell that was moved
 * with `acct use` is on that account, and what is started from it gets the same check as `--account`.
 */
export function shellAccount(harness: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!ACCOUNT_HARNESSES[harness]) return undefined;
  // A note that is there and can't be read stops the launch with words: without it nobody knows which account
  // this shell is on. No note at all reads as no names.
  return accountOfShell(harness, readAccounts(env), env);
}

function accountOfShell(harness: string, note: AccountsNote, env: NodeJS.ProcessEnv): string | undefined {
  return findProfile(harness, note, env).name;
}

/**
 * The named account whose folder this environment is on. The folder as it is written decides first. A folder
 * reached through a link is found by where it really is, and when two names lead to that same place, nobody can
 * tell which is meant: `ambiguous`.
 */
function findProfile(harness: string, note: AccountsNote, env: NodeJS.ProcessEnv): { name?: string; ambiguous: boolean; home: string } {
  const known = ACCOUNT_HARNESSES[harness]!;
  const told = env[known.variable]?.trim();
  const home = told ? resolve(told) : usualHome(harness, env);
  const candidates = Object.entries(note.profiles[harness] ?? {}).filter(([, profile]) => sameSignIn(known, profile, Boolean(told)));
  const exact = candidates.filter(([, profile]) => profileHome(harness, profile, env).home === home);
  if (exact.length > 1) return { ambiguous: true, home };
  if (exact.length === 1) return { name: exact[0]![0], ambiguous: false, home };
  const same = candidates.filter(([, profile]) => real(profileHome(harness, profile, env).home) === real(home));
  return same.length === 1 ? { name: same[0]![0], ambiguous: false, home } : { ambiguous: same.length > 1, home };
}

/**
 * The account a launch without `--account` starts on, when the shell is on a named one whose sign-in is proven.
 * Throws where `decideLaunch` refuses. Nothing where no account applies.
 */
export function shellLaunch(harness: string, env: NodeJS.ProcessEnv = process.env, how: "pane" | "headless" = "headless"): AccountLaunch | undefined {
  const decision = decideLaunch(harness, { how }, env);
  if (decision.kind === "refused") throw new Error(decision.reason);
  return decision.kind === "proven" || decision.kind === "as_is" ? decision.launch : undefined;
}

/**
 * The words that give a pane the folder the caller's shell is on, when no account was named. A pane inherits
 * nothing from the caller, so without them it would start wherever the Rex server was started. Only for people
 * who use accounts or moved the folder themselves: everybody else's command stays as it was.
 */
export function shellFolderPrefix(harness: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known) return [];
  // Somebody who never named an account gets the command they always got, whatever their shell has set.
  const note = readAccounts(env);
  const named = Object.keys(note.profiles[harness] ?? {}).length > 0 || murky(note, harness);
  if (!named) return [];
  const told = env[known.variable]?.trim();
  return told ? ["/usr/bin/env", `${known.variable}=${resolve(told)}`] : ["/usr/bin/env", "-u", known.variable];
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
  const folder = profileHome(harness, profile, env).home;
  return applyAccountLaunch({ account, label: account, harness, checked: known.checks, identity: null, variable: known.variable, home: profile.home, folder }, env);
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

/**
 * The environment for a new peer without a pane, after `decideLaunch`. On a proven account, or one to start as
 * it is, that is the account's folder without keys. Otherwise the caller's own, unchanged.
 */
export function accountLaunchEnv(harness: string, account: string | undefined, env: NodeJS.ProcessEnv, asIs = false, cwd?: string): NodeJS.ProcessEnv {
  const decision = decideLaunch(harness, { account, how: "headless", asIs, cwd }, env);
  if (decision.kind === "refused") throw new Error(decision.reason);
  if (decision.kind === "unnamed" && decision.folder) return { ...env, [decision.variable]: decision.folder };
  if (decision.kind !== "proven" && decision.kind !== "as_is") return env;
  warnUnchecked(decision.launch);
  topUp(decision.launch, env);
  return applyAccountLaunch(decision.launch, env);
}

/**
 * Whether a record of what a pane was started with is about the program that runs there now. The same program:
 * yes. Another one, as after a restart in that pane: yes unless it can be seen to use another folder. Where its
 * folder can't be seen, the record still counts: checking a sign-in once too often costs nothing.
 */
export function stillThatPeer(harness: string, started: { folder: string; pid?: number; usual?: boolean }, pid: number | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !started.pid || !pid || started.pid === pid) return true;
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return true;
  }
  if (!raw) return true;
  const entries = raw.split("\0");
  const value = (name: string) => entries.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1).trim();
  const told = value(known.variable);
  // Claude keeps its sign-in beside its usual folder, and inside the folder once the variable names one. So a
  // program told to use the usual folder is on another sign-in than one that was told nothing.
  if (known.beside && started.usual !== undefined && Boolean(told) === started.usual) return false;
  let folder: string;
  if (!told) folder = join(value("HOME") || env.HOME?.trim() || homedir(), known.usual);
  else if (isAbsolute(told)) folder = told;
  else {
    // A folder written relative to where that program stands. Where that can't be seen, nothing is concluded.
    try {
      folder = resolve(readlinkSync(`/proc/${pid}/cwd`), told);
    } catch {
      return true;
    }
  }
  return real(folder) === real(started.folder);
}

/**
 * The same for a pane, which inherits nothing from the caller: the environment to plan the launch with, the words
 * that go before the command, and the account to keep with the pane.
 */
export function paneLaunch(harness: string, ask: { account?: string; asIs?: boolean; cwd?: string }, env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; prefix: string[]; launch?: AccountLaunch } {
  const decision = decideLaunch(harness, { ...ask, how: "pane" }, env);
  switch (decision.kind) {
    case "refused":
      throw new Error(decision.reason);
    case "proven":
    case "as_is":
      warnUnchecked(decision.launch);
      topUp(decision.launch, env);
      return { env: applyAccountLaunch(decision.launch, env), prefix: accountCommandPrefix(decision.launch, env), launch: decision.launch };
    case "unnamed":
      return { env, prefix: decision.prefix };
    default:
      return { env, prefix: [] };
  }
}

/** Says once, beside the answer and not in it, that a harness was started without its sign-in being checked. */
export function warnUnchecked(launch: AccountLaunch): void {
  if (launch.checked) return;
  process.stderr.write(
    launch.asIs
      ? `rex-agents: ${launch.harness} starts in the folder of "${launch.account}" as it is. Nobody checked who is signed in there.\n`
      : `rex-agents: ${launch.harness} doesn't say who is signed in, so "${launch.account}" was not checked. It starts in that account's folder as it is.\n`,
  );
}

/**
 * The words that start a program with that account's folder, for a pane that inherits nothing from the caller.
 * Whatever the Rex server's own environment carries that would be used instead of the sign-in is taken away too.
 */
export function accountCommandPrefix(launch: AccountLaunch, env: NodeJS.ProcessEnv = process.env): string[] {
  // Also what the caller's own shell carries under a newer name: the Rex server may well carry the same.
  const without = stripped(launch.harness, env).flatMap((name) => ["-u", name]);
  // The usual folder is the usual folder of the caller's home, whatever home the Rex server was started with.
  // Every option of `env` comes before the first assignment: after one, `-u` would be taken for the program.
  const usual = ["-u", launch.variable, ...(launch.userHome ? [`HOME=${launch.userHome}`] : [])];
  return ["/usr/bin/env", ...without, ...(launch.home === null ? usual : [`${launch.variable}=${launch.home}`])];
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function signInHint(harness: string, home: string | null): string {
  const variable = ACCOUNT_HARNESSES[harness]!.variable;
  // In the usual folder, also from a shell that is on another account.
  const start = home === null ? `env -u ${variable} ${harness}` : `${variable}=${quote(home)} ${harness}`;
  return harness === "codex" ? `${start} login` : `${start}  (then /login)`;
}

/** Lines for a shell to `eval`, so that harnesses started from it use this account. */
export function accountShellLines(nameIn: string | undefined, harnessesIn: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  // A switch moves every harness or none. With something not understood for a harness it can't say where that
  // harness would be left, so it moves nothing. That is said before "no such account": the account may be among
  // what was not understood.
  const dim = Object.keys(ACCOUNT_HARNESSES).filter((h) => (harnessesIn?.length ? harnessesIn.includes(h) : true) && murky(note, h));
  if (dim.length > 0) {
    throw new Error(`This shell was not moved to "${name}".\n  The note says something about ${dim.join(", ")} that this version doesn't understand. See: rex-agents account list`);
  }
  if (!note.accounts[name]) throw new Error(`No account named "${name}".`);
  const harnesses = harnessesIn?.length ? harnessesIn : Object.keys(ACCOUNT_HARNESSES).filter((h) => note.profiles[h]?.[name]);
  if (harnesses.length === 0) throw new Error(`"${name}" has no folder on any harness yet.`);
  // All of them are checked before one line is printed: half a switch is worse than none. And all that is wrong
  // is said at once, not only the first.
  const wrong: string[] = [];
  const said = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/ Nothing was started\./, "").replace(AS_IS_HINT, "");
  const refuse = (): void => {
    if (wrong.length > 0) throw new Error(`This shell was not moved to "${name}".\n${wrong.map((line) => `  ${line}`).join("\n")}`);
  };
  const launches: AccountLaunch[] = [];
  for (const harness of harnesses) {
    try {
      launches.push(resolveAccountLaunch(harness, name, env, note));
    } catch (err) {
      wrong.push(said(err));
    }
  }
  refuse();
  // Only now is anything linked: a switch that is refused for one harness has changed no folder of another.
  for (const launch of launches) {
    try {
      topUp(launch, env);
    } catch (err) {
      wrong.push(said(err));
    }
  }
  refuse();
  const lines = launches.map((launch) => (launch.home === null ? `unset ${launch.variable}` : `export ${launch.variable}=${quote(launch.home)}`));
  // A key or token in this shell would be used instead of the account, so the switch takes it out of this shell.
  const keys = [...new Set(harnesses.flatMap((harness) => accountOverrides(harness, env)))];
  return [...lines, ...keys.map((key) => `unset ${key}`)];
}

/** Harnesses this shell keeps on another named account after a switch to `name`: that account has no folder there. */
export function leftBehind(nameIn: string | undefined, env: NodeJS.ProcessEnv = process.env): { harness: string; account: string }[] {
  const name = checkName(nameIn);
  const note = readAccounts(env);
  return Object.keys(ACCOUNT_HARNESSES)
    .filter((harness) => !note.profiles[harness]?.[name])
    .map((harness) => ({ harness, account: shellAccount(harness, env) }))
    .filter((row): row is { harness: string; account: string } => Boolean(row.account) && row.account !== name);
}

/** A shell function that makes `acct use NAME` change the shell it is typed in. */
export const ACCOUNT_SHELL_FUNCTION = `acct() {
  if [ "\${1-}" = use ]; then
    shift
    case "\${1-}" in
      ""|-h|--help) command rex-agents account env "$@"; return $? ;;
    esac
    _acct_lines="$(command rex-agents account env "$@")" || return 1
    case "$_acct_lines" in
      "export "*|"unset "*) eval "$_acct_lines" ;;
      *) unset _acct_lines; echo "acct: that was not a switch, so nothing changed" >&2; return 1 ;;
    esac
    unset _acct_lines
    command rex-agents account which
  else
    command rex-agents account "$@"
  fi
}`;
