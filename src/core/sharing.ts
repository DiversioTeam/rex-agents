/**
 * What an account's folder shares with the harness's usual folder: settings, skills and conversations. Only the
 * sign-in is an account's own.
 *
 * A harness reads everything from the one folder its variable names. So what is shared is a link in the
 * account's folder to the entry of the same name in the usual folder. Only names on a list are linked. A name
 * this version doesn't know stays where it is: a new file of a harness may hold a sign-in, and a link to that
 * would start work on another account than the one that was named.
 */

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redactSecrets } from "../security/redact.js";

export interface SharedName {
  name: string;
  /** A folder is made in the usual folder when it is not there yet, so the two never grow one each. */
  dir: boolean;
}

const file = (name: string): SharedName => ({ name, dir: false });
const dir = (name: string): SharedName => ({ name, dir: true });

/**
 * The names that are linked, per harness. Never a sign-in, a key store, a database or a cache: those are an
 * account's own. Codex's databases stay out until it is tried that two of them agree about one `sessions` folder.
 * Pi shares nothing yet: who is signed in there can't be checked.
 */
export const SHARED: Readonly<Record<string, readonly SharedName[]>> = Object.assign(Object.create(null) as Record<string, readonly SharedName[]>, {
  claude: [
    file("settings.json"),
    file("CLAUDE.md"),
    file("keybindings.json"),
    file("history.jsonl"),
    dir("skills"),
    dir("agents"),
    dir("commands"),
    dir("rules"),
    dir("output-styles"),
    dir("plugins"),
    dir("projects"),
    dir("file-history"),
    dir("todos"),
    dir("plans"),
  ],
  codex: [
    file("config.toml"),
    file("AGENTS.md"),
    file("hooks.json"),
    file("history.jsonl"),
    dir("skills"),
    dir("prompts"),
    dir("rules"),
    dir("plugins"),
    dir("sessions"),
    dir("archived_sessions"),
  ],
  pi: [],
});

/** Where a harness keeps its conversations, of the names above. A move needs this one shared. */
export const CONVERSATIONS: Readonly<Record<string, string>> = { claude: "projects", codex: "sessions" };

export interface ShareReport {
  harness: string;
  /** The usual folder: what the links point into. */
  hub: string;
  /** The account's folder. */
  home: string;
  /** Linked to the usual folder now. */
  shared: string[];
  /** Of those, linked by this call. */
  made: string[];
  /** A file or folder of the account's own under a shared name. It was there before; it is never replaced. */
  own: string[];
  /** Linked by rex-agents before, and a file or folder of its own now: something wrote over the link. */
  diverged: string[];
  /** Not in the usual folder, so there is nothing to link yet. */
  absent: string[];
  /** With `dry`: what a real run would link. Never counted as shared. */
  proposed: string[];
}

const RECORD = ".rex-agents-shared.json";

function recorded(home: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(home, RECORD), "utf8")) as { links?: unknown };
    return Array.isArray(parsed.links) ? parsed.links.filter((one): one is string => typeof one === "string") : [];
  } catch {
    return [];
  }
}

/** One writer of the record at a time: two starts at once each add their names to what the other wrote. */
function locked<T>(home: string, work: () => T): T {
  const lock = join(home, `${RECORD}.lock`);
  const until = Date.now() + 3000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      // A lock nobody let go of for half a minute was left by a program that is gone.
      if (age > 30_000 || Date.now() > until) {
        try {
          rmSync(lock, { recursive: true });
        } catch {
          // Somebody else took it away first.
        }
        if (Date.now() > until + 3000) throw new Error(`${lock} is held by another command.`);
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    return work();
  } finally {
    try {
      rmSync(lock, { recursive: true });
    } catch {
      // Gone already.
    }
  }
}

function record(home: string, links: readonly string[]): void {
  const path = join(home, RECORD);
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, links: [...new Set(links)].sort() }, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function kind(path: string): "none" | "link" | "real" {
  try {
    return lstatSync(path).isSymbolicLink() ? "link" : "real";
  } catch {
    return "none";
  }
}

/** Whether the link at `path` leads to `target`, also when the target is not there yet. */
function leadsTo(path: string, target: string): boolean {
  try {
    const to = resolve(dirname(path), readlinkSync(path));
    return to === resolve(target) || real(to) === real(target);
  } catch {
    return false;
  }
}

/** Makes a folder that another launch may be making at this moment. */
function makeFolder(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !isFolder(path)) throw err;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Links what is shared into an account's folder, and says what it found. Nothing that is there is ever replaced:
 * a file or folder of the account's own stays, and is reported. With `dry` nothing is changed at all.
 */
export function shareFolder(harness: string, hub: string, home: string, opts: { dry?: boolean } = {}): ShareReport {
  const report: ShareReport = { harness, hub, home, shared: [], made: [], own: [], diverged: [], absent: [], proposed: [] };
  const names = SHARED[harness] ?? [];
  // Without the usual folder there is nothing to share with, and without the account's there is nowhere to link.
  if (names.length === 0 || !isFolder(hub) || !isFolder(home) || real(hub) === real(home)) return report;
  const before = recorded(home);
  for (const one of names) {
    const target = join(hub, one.name);
    const link = join(home, one.name);
    const there = kind(link);
    if (there === "link") {
      if (!leadsTo(link, target)) {
        report.own.push(one.name);
        continue;
      }
      // A folder that went missing from the usual folder, as after an upgrade that renamed it, is made again:
      // a link to nowhere shares nothing, and a harness can't make a folder through one.
      if (one.dir && kind(target) === "none") {
        if (opts.dry) {
          report.proposed.push(one.name);
          continue;
        }
        makeFolder(target);
      }
      // A link whose end is not there, or is not what the name means, shares nothing.
      if (one.dir ? !isFolder(target) : kind(target) !== "none" && !isFile(target)) {
        report.absent.push(one.name);
        continue;
      }
      report.shared.push(one.name);
      continue;
    }
    if (there === "real") {
      (before.includes(one.name) ? report.diverged : report.own).push(one.name);
      continue;
    }
    // What stands under that name in the usual folder has to be what the name means: a folder for a folder, a
    // file for a file. A link to nowhere, or a file where a folder belongs, is not something to link to.
    const there2 = kind(target);
    if ((there2 === "none" && !one.dir) || (there2 !== "none" && (one.dir ? !isFolder(target) : !isFile(target)))) {
      report.absent.push(one.name);
      continue;
    }
    if (opts.dry) {
      // What would be linked is not linked: a screen that reads this must not call it shared.
      report.proposed.push(one.name);
      continue;
    }
    if (kind(target) === "none") makeFolder(target);
    try {
      symlinkSync(target, link);
    } catch (err) {
      // Two launches at once: the other one made it. Anything else is said by whoever called.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !leadsTo(link, target)) throw err;
    }
    report.shared.push(one.name);
    report.made.push(one.name);
  }
  if (!opts.dry && report.made.length > 0) {
    // Read again just before writing: another launch may have linked other names meanwhile, and its record must
    // not be lost. What was linked once stays on the record: that is how "written over" is told from "its own".
    locked(home, () => record(home, [...recorded(home), ...before, ...report.made]));
  }
  return report;
}

/**
 * Makes a link again where something wrote a file over it and the file says the same as the usual one. A file
 * that says something else is somebody's words: it stays, and is named.
 */
export function mendShare(harness: string, hub: string, home: string): { mended: string[]; differs: string[] } {
  const out = { mended: [] as string[], differs: [] as string[] };
  for (const name of shareFolder(harness, hub, home, { dry: true }).diverged) {
    const mine = join(home, name);
    const theirs = join(hub, name);
    const same = (path: string): boolean => {
      try {
        return statSync(path).isFile() && statSync(theirs).isFile() && readFileSync(path).equals(readFileSync(theirs));
      } catch {
        return false;
      }
    };
    // The usual entry must be another file than this one. It may be a link, as when settings are kept in a
    // folder of one's own. But a link that leads back here makes the two "agree" because they are one file, and
    // removing it would remove the only copy.
    if (kind(theirs) === "none" || !isFile(theirs) || real(mine) === real(theirs) || !same(mine)) {
      out.differs.push(name);
      continue;
    }
    // Set aside first, then link, then look again at what was set aside. A program that saved in between wrote
    // into the file that was set aside: then it no longer agrees, and it is put back as it is.
    const aside = `${mine}.rex-agents-${randomBytes(4).toString("hex")}`;
    // Whatever stands at the account's path after this, nothing is ever written over it: a program may save
    // there at any moment. What was set aside goes back only into an empty place, and is kept otherwise.
    const putBack = (): void => {
      if (kind(mine) === "link" && leadsTo(mine, theirs)) rmSync(mine);
      if (kind(mine) === "none") renameSync(aside, mine);
    };
    renameSync(mine, aside);
    try {
      symlinkSync(theirs, mine);
    } catch {
      putBack();
      out.differs.push(kind(aside) === "none" ? name : `${name} (an earlier copy was kept as ${aside})`);
      continue;
    }
    if (!same(aside)) {
      putBack();
      out.differs.push(kind(aside) === "none" ? name : `${name} (an earlier copy was kept as ${aside})`);
      continue;
    }
    rmSync(aside);
    out.mended.push(name);
  }
  return out;
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;

function plain(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const SHAPED_LIKE_A_KEY = /(^|[=:\s])(sk|pk|rk|rt|at|hf|key|tok|token|secret|bearer|ghp|gho|ghs|ghu|github_pat|glpat|xox[a-z])[-_][A-Za-z0-9]|eyJ[A-Za-z0-9_-]{8,}/i;

/**
 * Only a server that can be seen to carry nothing of its own is copied: a command and plain words, or a plain
 * address. Anything set for it (`env`, `headers`), an address with a name, a password or a question mark in it,
 * or a word that names or looks like a key is somebody's own: it stays where they put it.
 */
function carriesKey(server: Record<string, unknown>): boolean {
  if (Object.keys(plain(server.headers)).length > 0 || Object.keys(plain(server.env)).length > 0) return true;
  const words = [server.command, server.url, ...(Array.isArray(server.args) ? server.args : [])];
  for (const word of words) {
    if (word === undefined || word === null) continue;
    if (typeof word !== "string") return true;
    if (SECRET_NAME.test(word) || SHAPED_LIKE_A_KEY.test(word) || redactSecrets(word) !== word) return true;
    // An address can be its own key: a long piece of it that mixes letters and digits is taken for one.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word) && word.split(/[/?#&=]/).slice(3).some((piece) => piece.length >= 16 && /[A-Za-z]/.test(piece) && /[0-9]/.test(piece))) return true;
    if (/[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(word) || (/[a-z][a-z0-9+.-]*:\/\//i.test(word) && word.includes("?"))) return true;
  }
  // Anything else a server says about itself that this version doesn't know may be a way to sign in.
  return Object.keys(server).some((key) => !["type", "command", "args", "url"].includes(key));
}

export interface Seeded {
  /** MCP servers that came along. */
  servers: string[];
  /** MCP servers that were left out, because they carry a key. */
  left: string[];
  /** How many folders came along as trusted. */
  trusted: number;
}

/**
 * Claude keeps who is signed in, its MCP servers and which folders are trusted in one file, so that file can't
 * be shared. A new account's file starts with the servers and the trust answers of the usual one, once. Never
 * who is signed in, never a cache, never a server with a key of its own, and never over a file that is there.
 */
export function seedClaudeNote(usualNote: string, accountNote: string): Seeded | null {
  if (kind(accountNote) !== "none") return null;
  let usual: Record<string, unknown>;
  try {
    usual = plain(JSON.parse(readFileSync(usualNote, "utf8")));
  } catch {
    return null;
  }
  const seeded: Seeded = { servers: [], left: [], trusted: 0 };
  const servers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(plain(usual.mcpServers))) {
    if (carriesKey(plain(server))) seeded.left.push(name);
    else {
      servers[name] = server;
      seeded.servers.push(name);
    }
  }
  const projects: Record<string, unknown> = {};
  for (const [path, project] of Object.entries(plain(usual.projects))) {
    if (plain(project).hasTrustDialogAccepted === true) {
      projects[path] = { hasTrustDialogAccepted: true };
      seeded.trusted += 1;
    }
  }
  const note: Record<string, unknown> = {};
  for (const key of ["hasCompletedOnboarding", "lastOnboardingVersion", "theme"]) {
    if (usual[key] !== undefined && usual[key] !== null) note[key] = usual[key];
  }
  if (seeded.servers.length > 0) note.mcpServers = servers;
  if (seeded.trusted > 0) note.projects = projects;
  if (Object.keys(note).length === 0) return null;
  // Made in one step, and only where nothing is: never over what a harness wrote meanwhile.
  try {
    writeFileSync(accountNote, JSON.stringify(note, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
  return seeded;
}

/** Said in place of a setting's name when the settings are there and can't be read: then nobody can tell. */
export const UNREADABLE = "can't be read";

/** The text of a settings file. `null`: no such file. `undefined`: it is there, or a link is, and it can't be read. */
function settingsText(path: string): string | null | undefined {
  if (kind(path) === "none") return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** How many lists a line leaves open, counting only what stands outside quotes. */
function listsLeftOpen(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") break;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
  }
  return depth;
}

/**
 * Codex's settings, line by line: what stands before the first table (the settings of Codex as a whole), and the
 * names of all tables. Text and lists that run over lines are stepped over: a `[` inside them starts no table.
 * `null`: it can't be told where something ends.
 */
function readToml(text: string): { top: string[]; tables: string[] } | null {
  const top: string[] = [];
  const tables: string[] = [];
  let open: string | null = null;
  let lists = 0;
  let inTop = true;
  for (const line of text.split(/\r?\n/)) {
    if (open) {
      if (line.includes(open)) open = null;
      continue;
    }
    if (lists > 0) {
      lists += listsLeftOpen(line);
      continue;
    }
    const table = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (table) {
      inTop = false;
      tables.push(table[1]!.replace(/["'\s]/g, ""));
      continue;
    }
    const starts = /=\s*("""|''')/.exec(line);
    if (starts) {
      if (!line.slice(starts.index + starts[0].length).includes(starts[1]!)) open = starts[1]!;
    } else {
      const at = line.indexOf("=");
      if (at >= 0) lists = Math.max(0, listsLeftOpen(line.slice(at + 1)));
    }
    if (inTop) top.push(line);
  }
  return open || lists > 0 ? null : { top, tables };
}

/**
 * Settings that make a harness use another credential than the sign-in in its folder. Settings are shared, so
 * one of these reaches every account, and the sign-in that was checked is then not the one that is used.
 * Settings that are there and can't be read count too: what can't be read can't be shown to name none.
 */
export function signInSettings(harness: string, folder: string, keys: readonly string[]): string[] {
  const found: string[] = [];
  if (harness === "claude") {
    const text = settingsText(join(folder, "settings.json"));
    if (text === null) return [];
    let settings: unknown;
    try {
      settings = JSON.parse(text ?? "{");
    } catch {
      return [UNREADABLE];
    }
    if (plain(settings) !== settings) return [UNREADABLE];
    for (const key of ["apiKeyHelper", "awsCredentialExport", "awsAuthRefresh", "gcpAuthRefresh"]) {
      const value = plain(settings)[key];
      if (value !== undefined && value !== null && value !== "") found.push(key);
    }
    for (const name of Object.keys(plain(plain(settings).env))) {
      if (keys.includes(name)) found.push(`env.${name}`);
    }
  }
  if (harness === "codex") {
    const text = settingsText(join(folder, "config.toml"));
    if (text === null) return [];
    const toml = text === undefined ? null : readToml(text);
    if (!toml) return [UNREADABLE];
    // Anything said about the provider Codex signs in to, in a table of its own, changes where that sign-in goes.
    if (toml.tables.some((name) => name === "model_providers.openai" || name.startsWith("model_providers.openai."))) found.push("[model_providers.openai]");
    for (const line of toml.top) {
      // The same said with a dot: model_providers.openai.base_url = "…"
      if (/^\s*["']?model_providers["']?\s*\.\s*["']?openai["']?\s*[.=]/.test(line)) found.push("model_providers.openai");
      const match = /^\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=\s*(.*?)\s*(#.*)?$/.exec(line);
      if (!match) continue;
      const key = match[1] ?? match[2] ?? match[3]!;
      // A name written with an escape in it can spell any setting.
      if (key.includes("\\")) return [UNREADABLE];
      const value = match[4]!;
      if (key === "model_provider" && !/^["']openai["']$/.test(value)) found.push(key);
      if (key === "profile" || key === "openai_base_url" || key === "chatgpt_base_url") found.push(key);
      // Kept in the system's keyring, the sign-in is not the one in this folder.
      if (key === "cli_auth_credentials_store" && !/^["']file["']$/.test(value)) found.push(key);
    }
  }
  return found;
}

/** Whether an account's folder reaches the usual folder's conversations: what a move to that account resumes. */
export function sharesConversations(harness: string, hub: string, home: string): boolean {
  const name = CONVERSATIONS[harness];
  if (!name) return false;
  if (real(hub) === real(home)) return true;
  return existsSync(join(home, name)) && real(join(home, name)) === real(join(hub, name));
}

/**
 * The same for an account's own folder, and for what its next start would link into it: settings it doesn't have
 * yet come from the usual folder at that start, so they count before the start and not after it.
 */
export function signInSettingsFor(harness: string, home: string, hub: string, keys: readonly string[]): string[] {
  const name = harness === "codex" ? "config.toml" : "settings.json";
  let own = signInSettings(harness, home, keys);
  // The account's link to the usual settings, where the usual folder has none: there are no settings, and none
  // can come to life but the ones a harness writes there itself.
  if (own.includes(UNREADABLE) && kind(join(home, name)) === "link" && leadsTo(join(home, name), join(hub, name)) && kind(join(hub, name)) === "none") own = [];
  // Settings it doesn't have yet come at its next start. So do settings behind a link that leads nowhere yet.
  const coming = real(home) !== real(hub) && (kind(join(home, name)) === "none" || own.includes(UNREADABLE)) && (SHARED[harness] ?? []).some((one) => one.name === name) ? signInSettings(harness, hub, keys) : [];
  return [...new Set([...own, ...coming])];
}
