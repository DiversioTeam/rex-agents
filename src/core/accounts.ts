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
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { redactSecrets } from "../security/redact.js";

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
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_AWS_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_GATEWAY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    ],
  },
  codex: { variable: "CODEX_HOME", usual: ".codex", checks: true, overrides: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY"] },
  pi: { variable: "PI_CODING_AGENT_DIR", usual: join(".pi", "agent"), checks: false, overrides: [] },
});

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
    accounts[name] = { label: goodLabel(label) ? label : name[0]!.toUpperCase() + name.slice(1) };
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
    accounts[name] = untouched ? was : { ...was, label: value.label };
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
function readSignIn(harness: string, home: string, usual: boolean): { identity: string | null; unknown: boolean; keyed: boolean } {
  const file = harness === "claude" ? (usual ? join(dirname(home), ".claude.json") : join(home, ".claude.json")) : harness === "codex" ? join(home, "auth.json") : null;
  if (!file) return { identity: null, unknown: false, keyed: false };
  // At Claude the credential itself is in another file of the folder.
  const credential = harness === "claude" ? join(home, ".credentials.json") : null;
  // A link in an account's own folder could point at another account's sign-in: the file that says who, or the
  // file that holds the credential itself. The usual places may be links.
  if (!usual && (isLink(file) || (credential !== null && isLink(credential)))) return { identity: null, unknown: true, keyed: false };
  const reach = (path: string): "there" | "absent" | "shut" => {
    try {
      accessSync(path, constants.R_OK);
      return "there";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "shut";
    }
  };
  // Not there is nobody. Not reachable is not that.
  const said = reach(file);
  const held = credential === null ? "absent" : reach(credential);
  if (said === "shut" || held === "shut") return { identity: null, unknown: true, keyed: false };
  if (said === "absent") return { identity: null, unknown: false, keyed: held === "there" };
  const parsed = readJson(file);
  if (!parsed) return { identity: null, unknown: true, keyed: false };
  const holder = (harness === "claude" ? parsed.oauthAccount : parsed.tokens) as Record<string, unknown> | undefined;
  // In its usual place Claude keeps this file beside its folder, not in it.
  const number = harness === "claude" ? (holder?.organizationUuid ?? holder?.accountUuid) : holder?.account_id;
  // Codex with a key in the file uses the key, whatever tokens were left beside it.
  const byKey = harness === "codex" && typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.length > 0;
  if (byKey) return { identity: null, unknown: false, keyed: true };
  if (number === undefined || number === null || number === "") {
    // Something to sign in with is there, and nothing says whose it is.
    return { identity: null, unknown: false, keyed: (holder !== undefined && holder !== null) || held === "there" };
  }
  const identity = text(number);
  return { identity, unknown: identity === null, keyed: false };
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
  const read = readSignIn(harness, home, usual);
  if (read.unknown) return { state: "unknown", signedInAs: null };
  const now = read.identity;
  // A recorded account whose folder now holds a way to sign in that says no number: a key, or a credential
  // without its record. Whose it is can't be told, and that is not "nobody".
  if (!now && read.keyed && profile.identity) return { state: "unknown", signedInAs: null };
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
    // With the variable set, Claude reads the sign-in inside the folder, not the one beside it: another place
    // than the usual account, also when the variable names the usual folder.
    const at = findProfile(harness, note, env);
    const overriddenBy = accountOverrides(harness, env);
    if (!at.name) {
      // A folder without a name can still hold a sign-in that has one. Then that is the plan in use here.
      const here = known.checks ? readSignIn(harness, home, !told).identity : null;
      const signedInAs = here ? (Object.entries(note.profiles[harness] ?? {}).find(([, profile]) => profile.identity === here)?.[0] ?? null) : null;
      return { harness, account: null, label: null, home, state: "unnamed" as const, signedInAs, overriddenBy };
    }
    const account = at.name;
    const profile = note.profiles[harness]![account]!;
    return { harness, account, label: note.accounts[account]?.label ?? account, home, ...stateOf(harness, profile, note, env), overriddenBy };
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
  return changing(env, () => addAccountNow(nameIn, opts, env));
}

function addAccountNow(nameIn: string | undefined, opts: AddAccountOptions, env: NodeJS.ProcessEnv): ProfileRow[] {
  const name = checkName(nameIn);
  const harnesses = (opts.harnesses?.length ? opts.harnesses : Object.keys(ACCOUNT_HARNESSES)).map((h) => (checkHarness(h), h));
  const note = readAccounts(env);
  // A label that was given changes it. Otherwise the one it has stays.
  const label = (opts.label ?? note.accounts[name]?.label ?? name[0]!.toUpperCase() + name.slice(1)).trim();
  if (!goodLabel(label)) {
    throw new Error("A label is 1 to 24 characters and never an address. It is what shows on screens that get shared.");
  }
  // Only what this call makes is recorded. A folder that already has this name keeps the sign-in that was
  // recorded for it: somebody else signed in there since is a matter for `adopt`, which says so.
  const made: string[] = [];
  const raw = plain(asRead.get(note)?.raw.profiles);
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
      if (fresh) mkdirSync(home, { recursive: true, mode: 0o700 });
      profiles[name] = { home, identity: null };
      if (fresh) made.push(harness);
    }
  }
  if (opts.usual && !opts.harnesses?.length && !note.accounts[name] && !made.some((harness) => ACCOUNT_HARNESSES[harness]!.checks)) {
    throw new Error("Nobody is signed in to Claude or Codex in the usual folders, so there is nothing to name. Sign in first, or name one harness with --harness.");
  }
  note.accounts[name] = { label };
  recordIdentities(note, name, opts.usual ? made : [], env);
  writeAccounts(note, env);
  return listProfiles(env).filter((row) => row.account === name);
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
  /** Whether the sign-in could be compared with the recorded one. Pi doesn't say who is signed in. */
  checked: boolean;
  /** The provider's number that was found there and matched. Kept with a peer, to see later whether it changed. */
  identity: string | null;
  variable: string;
  /** The folder to start in. `null`: the usual one, so the variable must be unset. */
  home: string | null;
}

/**
 * What a launch on this account needs. Refuses when the folder has nobody signed in, or somebody other than
 * the recorded account: starting there would spend another plan than the one that was named.
 */
export function resolveAccountLaunch(
  harness: string,
  nameIn: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  /** The note as it was already read for this launch, so the name and the folder come from one reading. */
  read?: AccountsNote,
): AccountLaunch {
  const name = checkName(nameIn);
  const known = checkHarness(harness);
  const note = read ?? readAccounts(env);
  const profile = note.profiles[harness]?.[name];
  if (!note.accounts[name] || !profile) {
    const have = Object.keys(note.profiles[harness] ?? {});
    throw new Error(
      `No ${harness} account named "${name}". ` +
        (have.length ? `There ${have.length === 1 ? "is" : "are"}: ${have.join(", ")}.` : `Add one with: rex-agents account add ${name}`),
    );
  }
  const { home } = profileHome(harness, profile, env);
  if (profile.home !== null && isLink(home)) {
    throw new Error(`The ${harness} folder of "${name}" is a link, not a folder: ${home}. Nothing was started.`);
  }
  // Where nobody can be checked, the folder at least has to be one.
  if (!known.checks && profile.home !== null) {
    let folder = false;
    try {
      accessSync(home, constants.R_OK | constants.X_OK);
      folder = statSync(home).isDirectory();
    } catch {
      folder = false;
    }
    if (!folder) throw new Error(`The ${harness} folder of "${name}" is not there, is not a folder or can't be opened: ${home}. Nothing was started.`);
  }
  const { state, signedInAs } = stateOf(harness, profile, note, env);
  const label = note.accounts[name]!.label;
  if (state === "unknown") {
    throw new Error(
      `Can't tell who is signed in to ${harness} for "${name}": its sign-in is a link or can't be understood. Nothing was started. Sign in there again: ${signInHint(harness, profile.home)}`,
    );
  }
  if (state === "signed_out") {
    throw new Error(`Nobody is signed in to ${harness} for "${name}". Sign in once: ${signInHint(harness, profile.home)}`);
  }
  if (state === "other") {
    throw new Error(
      `${harness} for "${name}" is signed in as ${signedInAs ? `"${signedInAs}"` : "an account without a name"}, not as the one recorded. ` +
        // A sign-in that already has a name can't be given a second one, so adopting is no way out of that.
        `Nothing was started. Sign in there with the right account${signedInAs ? "." : `, or record this one: rex-agents account adopt ${name} ${harness}`}`,
    );
  }
  if (state === "unrecorded") {
    throw new Error(`"${name}" has a ${harness} sign-in that was never recorded. Check it is the right one, then: rex-agents account adopt ${name} ${harness}`);
  }
  return { account: name, label, harness, checked: known.checks, identity: known.checks ? profile.identity : null, variable: known.variable, home: profile.home === null ? null : home };
}

/**
 * Before a prompt goes to a peer that was started on a named account: is the sign-in that was checked when it
 * started still the one in its folder? The peer is held to the folder and the number it was started with, not to
 * what its account's name means today: a name can be forgotten or given to another folder while the peer runs.
 */
export function recheckAccount(
  harness: string,
  started: { account?: string; accountHome?: string | null; accountIdentity?: string | null } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !known.checks || !started?.account) return;
  if (!started.accountIdentity) {
    throw new Error(`The record of this peer names the account "${started.account}" and not the sign-in that was checked, so it can't be told whether it changed. Nothing was sent. Start a new peer.`);
  }
  const usual = started.accountHome === null || started.accountHome === undefined;
  const home = usual ? usualHome(harness, env) : resolve(started.accountHome!);
  const now = signedInIdentity(harness, home, usual);
  if (now === started.accountIdentity) return;
  throw new Error(
    `${harness} for "${started.account}" is ${now ? "signed in as somebody else than when this peer started" : "no longer signed in"}. ` +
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
  for (const name of [...(ACCOUNT_HARNESSES[launch.harness]?.overrides ?? []), ...accountOverrides(launch.harness, env)]) delete next[name];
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
  const exact = candidates.find(([, profile]) => profileHome(harness, profile, env).home === home);
  if (exact) return { name: exact[0], ambiguous: false, home };
  const same = candidates.filter(([, profile]) => real(profileHome(harness, profile, env).home) === real(home));
  return same.length === 1 ? { name: same[0]![0], ambiguous: false, home } : { ambiguous: same.length > 1, home };
}

/**
 * The account a launch without `--account` is held to: the one the shell is on, when somebody else is signed in to
 * its folder or its sign-in is the recorded one. A folder where nobody is signed in, or whose sign-in was never
 * recorded, is not a reason to refuse what always worked: somebody may use that harness with a key.
 */
export function shellLaunch(harness: string, env: NodeJS.ProcessEnv = process.env, how: "pane" | "headless" = "headless"): AccountLaunch | undefined {
  const known = ACCOUNT_HARNESSES[harness];
  if (!known) return undefined;
  // One reading of the note for the whole decision: which name the shell's folder has, and what that name holds.
  const note = readAccounts(env);
  const at = findProfile(harness, note, env);
  if (!at.name) {
    // No name for this folder. That is "never named" only when everything the note says about this harness was
    // understood, and when no two names lead to this one place. Otherwise nobody can tell, and that is refused.
    if (at.ambiguous) throw new Error(`Two ${harness} accounts lead to the folder this shell is on (${at.home}), so it can't be told which one is meant. Nothing was started.`);
    if (murky(note, harness)) {
      throw new Error(
        `The note says something about ${harness} that this version doesn't understand, so it can't be told which account this shell is on. ` +
          `See: rex-agents account list. Nothing was started.`,
      );
    }
    return undefined;
  }
  const name = at.name;
  const profile = note.profiles[harness]![name]!;
  const { state } = stateOf(harness, profile, note, env);
  // Not being able to tell is no reason to let it through: that is refused, with words.
  if (state === "unknown") return resolveAccountLaunch(harness, name, env, note);
  // Never recorded: nobody said yet which sign-in belongs here. Another named sign-in in this folder is what the
  // screen calls "ANOTHER SIGN-IN", and what the screen says starts nothing does not start. A key in the shell
  // excuses that only where the key reaches the peer: a pane inherits nothing from the caller, and a headless
  // peer is started without the variables of the harness that starts it.
  if (known.checks && !profile.identity) {
    const reaches = how === "headless" && accountOverrides(harness, env).some((key) => !key.startsWith("CLAUDE_CODE_"));
    return state === "other" && !reaches ? resolveAccountLaunch(harness, name, env, note) : undefined;
  }
  if (state === "signed_out" || state === "unrecorded") return undefined;
  return resolveAccountLaunch(harness, name, env, note);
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
  return applyAccountLaunch({ account, label: account, harness, checked: known.checks, identity: null, variable: known.variable, home: profile.home }, env);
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
 * The environment for a new peer on that account, after checking the sign-in. Without an account it is the one
 * the caller's shell is on, when that is a named one: it gets the same check. Otherwise unchanged.
 */
export function accountLaunchEnv(harness: string, account: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const launch = account ? resolveAccountLaunch(harness, account, env) : shellLaunch(harness, env);
  if (!launch) return env;
  warnUnchecked(launch);
  return applyAccountLaunch(launch, env);
}

/** Says once, beside the answer and not in it, that a harness was started without its sign-in being checked. */
export function warnUnchecked(launch: AccountLaunch): void {
  if (launch.checked) return;
  process.stderr.write(`rex-agents: ${launch.harness} doesn't say who is signed in, so "${launch.account}" was not checked. It starts in that account's folder as it is.\n`);
}

/**
 * The words that start a program with that account's folder, for a pane that inherits nothing from the caller.
 * Whatever the Rex server's own environment carries that would be used instead of the sign-in is taken away too.
 */
export function accountCommandPrefix(launch: AccountLaunch): string[] {
  // Also what the caller's own shell carries under a newer name: the Rex server may well carry the same.
  const names = [...new Set([...(ACCOUNT_HARNESSES[launch.harness]?.overrides ?? []), ...accountOverrides(launch.harness)])];
  const without = names.flatMap((name) => ["-u", name]);
  return ["/usr/bin/env", ...without, ...(launch.home === null ? ["-u", launch.variable] : [`${launch.variable}=${launch.home}`])];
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
  const lines = harnesses.map((harness) => {
    try {
      const launch = resolveAccountLaunch(harness, name, env, note);
      return launch.home === null ? `unset ${launch.variable}` : `export ${launch.variable}=${quote(launch.home)}`;
    } catch (err) {
      wrong.push((err instanceof Error ? err.message : String(err)).replace(/ Nothing was started\./, ""));
      return "";
    }
  });
  if (wrong.length > 0) throw new Error(`This shell was not moved to "${name}".\n${wrong.map((line) => `  ${line}`).join("\n")}`);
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
