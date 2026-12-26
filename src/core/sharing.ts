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
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  /** There in the usual folder, and not what the name means: a file for a folder, a link to nowhere or back to the folder itself. */
  unfit: string[];
  /** How many answers about hooks, given for the usual folder, were said again for this one (Codex). */
  hooks?: number;
  /** Could not be linked this time, and why. */
  failed: string[];
  why?: string;
  /** Folders this call made in the usual folder, so that the two never grow one each. */
  hubMade: string[];
}

const RECORD = ".rex-agents-shared.json";
/** Shared files that a running harness holds open and adds lines to. */
const KEPT_OPEN = new Set(["history.jsonl"]);

function recorded(home: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(home, RECORD), "utf8")) as { links?: unknown };
    return Array.isArray(parsed.links) ? parsed.links.filter((one): one is string => typeof one === "string") : [];
  } catch {
    return [];
  }
}

/**
 * One writer of the record at a time: two starts at once each add their names to what the other wrote. Where the
 * lock can't be had in a few seconds, nothing is recorded this time: the links are what matters, and they are made.
 */
function locked(home: string, work: () => void): void {
  const lock = join(home, `${RECORD}.lock`);
  const until = Date.now() + 4000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > until) return;
      let held;
      try {
        held = lstatSync(lock);
      } catch {
        continue;
      }
      // Something of that name that is not a lock of this tool's is left alone.
      if (!held.isDirectory()) return;
      // A lock nobody let go of for half a minute was left by a program that is gone. Only an empty one is taken away.
      if (Date.now() - held.mtimeMs > 30_000) {
        try {
          rmdirSync(lock);
        } catch {
          return;
        }
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    work();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Gone already.
    }
  }
}

function record(home: string, links: readonly string[]): void {
  const path = join(home, RECORD);
  // A file of that name that this version did not write is somebody's. It is kept, and nothing is recorded.
  try {
    const was = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; links?: unknown } | null;
    if (!was || was.version !== 1 || !Array.isArray(was.links)) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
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

/**
 * Whether what stands under a shared name in the usual folder is what the name means: a folder for a folder, a
 * file for a file. A link that leads back to the usual folder itself, or to a folder it lies in, would put the
 * usual sign-in inside the account's folder.
 */
function fits(one: SharedName, target: string, hub: string): boolean {
  if (!one.dir) return isFile(target);
  if (!isFolder(target)) return false;
  const [to, usual] = [real(target), real(hub)];
  return to !== usual && !usual.startsWith(to.endsWith("/") ? to : `${to}/`);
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
  const report: ShareReport = { harness, hub, home, shared: [], made: [], own: [], diverged: [], absent: [], proposed: [], unfit: [], failed: [], hubMade: [] };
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
      if (kind(target) !== "none" && !fits(one, target, hub)) {
        report.unfit.push(one.name);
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
    if (there2 === "none" && !one.dir) {
      report.absent.push(one.name);
      continue;
    }
    if (there2 !== "none" && !fits(one, target, hub)) {
      report.unfit.push(one.name);
      continue;
    }
    if (opts.dry) {
      // What would be linked is not linked: a screen that reads this must not call it shared.
      report.proposed.push(one.name);
      continue;
    }
    try {
      if (kind(target) === "none") {
        makeFolder(target);
        report.hubMade.push(target);
      }
      try {
        symlinkSync(target, link);
      } catch (err) {
        // Two launches at once: the other one made it.
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !leadsTo(link, target)) throw err;
      }
    } catch (err) {
      // One name that can't be linked, as in a usual folder that may not be written, is said. The others go on.
      report.failed.push(one.name);
      report.why ??= (err as NodeJS.ErrnoException).code === "EACCES" ? `${hub} may not be written` : err instanceof Error ? err.message : String(err);
      continue;
    }
    report.shared.push(one.name);
    report.made.push(one.name);
  }
  if (!opts.dry && report.made.length > 0) {
    // Read again just before writing: another launch may have linked other names meanwhile, and its record must
    // not be lost. What was linked once stays on the record: that is how "written over" is told from "its own".
    try {
      locked(home, () => record(home, [...recorded(home), ...before, ...report.made]));
    } catch {
      // The links are made. A record that can't be written, as on a full disk, only means that a link written
      // over later is taken for a file of the account's own.
    }
  }
  if (!opts.dry && harness === "codex") {
    try {
      const carried = carryCodexHooks(home, hub);
      if (carried > 0) report.hooks = carried;
    } catch {
      // Then Codex asks about its hooks in this folder, as it would have.
    }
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
    // A file that programs keep open and add to is never swapped under them: what they add after that would
    // go to a file nobody sees any more.
    if (KEPT_OPEN.has(name)) {
      out.differs.push(name);
      continue;
    }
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
      try {
        // Put back under its name only into an empty place, in one step: where something stands by now, it stays
        // and what was set aside is kept beside it.
        linkSync(aside, mine);
        rmSync(aside);
      } catch {
        // Kept as it is, and named to the person.
      }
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
    for (const address of word.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi) ?? []) {
      if (address.split(/[/?#&=]/).slice(3).some((piece) => piece.length >= 16 && /[A-Za-z]/.test(piece) && /[0-9]/.test(piece))) return true;
    }
    if (/[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(word) || (/[a-z][a-z0-9+.-]*:\/\//i.test(word) && word.includes("?"))) return true;
  }
  // Anything else a server says about itself that this version doesn't know may be a way to sign in.
  // (`env` and `headers` are known, and were seen to be empty above.)
  return Object.keys(server).some((key) => !["type", "command", "args", "url", "env", "headers"].includes(key));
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
  try {
    lstatSync(path);
  } catch (err) {
    // Not there is no settings. A folder that may not be entered, or a link that turns in a circle, is not that.
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
  }
  try {
    // Some editors put a mark before the first character. It is not part of the settings.
    return readFileSync(path, "utf8").replace(/^\ufeff/, "");
  } catch {
    return undefined;
  }
}

/** A text value as it is meant, whichever quotes it is written in and however its letters are spelled. */
function meant(value: string): string {
  if (value.startsWith(THREE_DOUBLE) && value.endsWith(THREE_DOUBLE) && value.length >= 6) return decodeBasic(value.slice(3, -3).replace(/^\n/, ""), true) ?? value;
  if (value.startsWith(THREE_SINGLE) && value.endsWith(THREE_SINGLE) && value.length >= 6) return value.slice(3, -3).replace(/^\n/, "");
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return decodeBasic(value.slice(1, -1)) ?? value;
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1);
  return value;
}

interface TomlEntry {
  /** The table it stands in, as its parts. Empty: before the first table. */
  table: string[];
  key: string[];
  /** The value as it is written. */
  value: string;
}

const BARE_VALUE = /^(true|false|[+-]?(inf|nan)|[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?|0x[0-9a-fA-F](_?[0-9a-fA-F])*|0o[0-7](_?[0-7])*|0b[01](_?[01])*|\d{4}-\d{2}-\d{2}([Tt]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(:\d{2}(\.\d+)?)?)$/;
const THREE_DOUBLE = '"'.repeat(3);
const THREE_SINGLE = "'".repeat(3);

/** A text in double quotes as it is meant. `null`: an escape that TOML doesn't have. */
function decodeBasic(raw: string, lines = false): string | null {
  let out = "";
  for (let j = 0; j < raw.length; j++) {
    const c = raw[j]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const next = raw[++j];
    // (`e` for escape and `x` with two digits are newer TOML, and Codex's reader takes them.)
    const plain: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
    if (next !== undefined && next in plain) out += plain[next];
    else if (next === "u" || next === "U" || next === "x") {
      const size = next === "x" ? 2 : next === "u" ? 4 : 8;
      const hex = raw.slice(j + 1, j + 1 + size);
      if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex)) return null;
      const point = Number.parseInt(hex, 16);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return null;
      out += String.fromCodePoint(point);
      j += size;
    } else if (lines && next !== undefined && /[ \t\n]/.test(next)) {
      // A backslash at the end of a line takes the line break and what is blank after it away.
      const rest = /^[ \t]*\n\s*/.exec(raw.slice(j));
      if (!rest) return null;
      j += rest[0].length - 1;
    } else return null;
  }
  return out;
}

/**
 * Codex's settings, read for their shape: every table and every `key = value`, with texts, lists and tables in
 * braces stepped over as wholes. `null` whenever something is not TOML this reader is sure of: a file that Codex
 * may read another way than this does can't be shown to name no credential.
 */
function readToml(input: string): TomlEntry[] | null {
  const s = input.replace(/\r\n/g, "\n");
  // No character that isn't text: a stray carriage return, a zero, another encoding.
  if (/[\u0000-\u0008\u000b-\u001f\u007f\ufffd]/.test(s)) return null;
  const out: TomlEntry[] = [];
  let i = 0;
  let table: string[] = [];
  let scope = "";
  let depth = 0;
  const tables = new Set<string>();
  const keys = new Set<string>();
  const blank = () => {
    while (s[i] === " " || s[i] === "\t") i++;
  };
  const anything = () => {
    for (;;) {
      blank();
      if (s[i] === "#") while (i < s.length && s[i] !== "\n") i++;
      if (s[i] === "\n") i++;
      else return;
    }
  };
  const restOfLine = (): boolean => {
    blank();
    if (s[i] === "#") while (i < s.length && s[i] !== "\n") i++;
    if (i >= s.length) return true;
    if (s[i] !== "\n") return false;
    i++;
    return true;
  };
  const closing = (from: number): number => {
    for (let j = from; j < s.length; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === '"') return j;
      else if (s[j] === "\n") return -1;
    }
    return -1;
  };
  const key = (): string[] | null => {
    const path: string[] = [];
    for (;;) {
      blank();
      let part: string;
      if (s[i] === '"') {
        const j = closing(i + 1);
        if (j < 0) return null;
        const said = decodeBasic(s.slice(i + 1, j));
        if (said === null) return null;
        part = said;
        i = j + 1;
      } else if (s[i] === "'") {
        const j = s.indexOf("'", i + 1);
        if (j < 0 || s.slice(i + 1, j).includes("\n")) return null;
        part = s.slice(i + 1, j);
        i = j + 1;
      } else {
        const bare = /^[A-Za-z0-9_-]+/.exec(s.slice(i, i + 256));
        if (!bare) return null;
        part = bare[0];
        i += part.length;
      }
      path.push(part);
      blank();
      if (s[i] !== ".") return path;
      i++;
    }
  };
  const value = (): boolean => {
    if (s.startsWith(THREE_DOUBLE, i)) {
      let j = i + 3;
      for (;;) {
        const k = s.indexOf(THREE_DOUBLE, j);
        if (k < 0) return false;
        let slashes = 0;
        while (s[k - 1 - slashes] === "\\") slashes++;
        if (slashes % 2 === 1) {
          j = k + 1;
          continue;
        }
        let end = k + 3;
        while (s[end] === '"' && end < k + 5) end++;
        if (decodeBasic(s.slice(i + 3, end - 3), true) === null) return false;
        i = end;
        return true;
      }
    }
    if (s.startsWith(THREE_SINGLE, i)) {
      const k = s.indexOf(THREE_SINGLE, i + 3);
      if (k < 0) return false;
      i = k + 3;
      while (s[i] === "'") i++;
      return true;
    }
    if (s[i] === '"') {
      const j = closing(i + 1);
      if (j < 0 || decodeBasic(s.slice(i + 1, j)) === null) return false;
      i = j + 1;
      return true;
    }
    if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0 || s.slice(i + 1, j).includes("\n")) return false;
      i = j + 1;
      return true;
    }
    if (s[i] === "[") {
      if (++depth > 64) return false;
      i++;
      for (;;) {
        anything();
        if (s[i] === "]") break;
        if (!value()) return false;
        anything();
        if (s[i] === ",") i++;
        else if (s[i] !== "]") return false;
      }
      i++;
      depth--;
      return true;
    }
    if (s[i] === "{") {
      if (++depth > 64) return false;
      i++;
      // Newer TOML lets a table in braces run over lines and end in a comma. Codex's reader takes that.
      anything();
      if (s[i] !== "}") {
        const inside = new Set<string>();
        for (;;) {
          const name = key();
          if (!name || inside.has(name.join("\0"))) return false;
          inside.add(name.join("\0"));
          if (s[i] !== "=") return false;
          i++;
          blank();
          // What is named in braces is named under the name the braces stand for.
          const outer = within;
          within = [...outer, ...name];
          nested.push(within);
          const fine = value();
          within = outer;
          if (!fine) return false;
          anything();
          if (s[i] === ",") {
            i++;
            anything();
            if (s[i] === "}") break;
            continue;
          }
          if (s[i] !== "}") return false;
          break;
        }
      }
      i++;
      depth--;
      return true;
    }
    const bare = /^[A-Za-z0-9_+\-.:]+/.exec(s.slice(i, i + 128));
    if (!bare || !BARE_VALUE.test(bare[0])) return false;
    i += bare[0].length;
    // A day and a time may be written with a space between them.
    const time = /^\d{4}-\d{2}-\d{2}$/.test(bare[0]) ? /^ \d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})?/.exec(s.slice(i, i + 40)) : null;
    if (time) i += time[0].length;
    return true;
  };
  const lists = new Map<string, number>();
  let within: string[] = [];
  const nested: string[][] = [];
  while (i < s.length) {
    anything();
    if (i >= s.length) break;
    if (s[i] === "[") {
      const many = s[i + 1] === "[";
      i += many ? 2 : 1;
      const path = key();
      if (!path || !s.startsWith(many ? "]]" : "]", i)) return null;
      i += many ? 2 : 1;
      if (!restOfLine()) return null;
      table = path;
      // The same table twice is not TOML. A list of tables may have many of one name.
      // Each entry of a list of tables has tables and names of its own: what stood under an earlier one is not
      // "the same table twice".
      const name = path.join("\0");
      if (many) lists.set(name, (lists.get(name) ?? 0) + 1);
      // The entry of a list of tables this one stands under, if any: the longest such name that it begins with.
      const under = [...lists.keys()].filter((one) => name === one || name.startsWith(`${one}\0`)).sort((x, y) => y.length - x.length)[0];
      scope = under ? `${under}#${lists.get(under)}\0${name}` : name;
      if (!many) {
        if (tables.has(scope)) return null;
        tables.add(scope);
      }
      continue;
    }
    const path = key();
    if (!path || s[i] !== "=") return null;
    i++;
    blank();
    const from = i;
    within = path;
    nested.length = 0;
    if (!value()) return null;
    const written = s.slice(from, i);
    if (!restOfLine()) return null;
    const id = `${scope}\0\0${path.join("\0")}`;
    if (keys.has(id)) return null;
    keys.add(id);
    out.push({ table, key: path, value: written });
    for (const inner of nested) out.push({ table, key: inner, value: "" });
  }
  return out;
}

/** Settings of Codex as a whole that send its sign-in somewhere else, or take it from somewhere else. */
const CODEX_ELSEWHERE = new Set(["profile", "openai_base_url", "chatgpt_base_url", "forced_login_method", "forced_chatgpt_workspace_id", "preferred_auth_method", "experimental_bearer_token"]);

/** What in Claude's settings can be set for a session and is not a way to sign in: which model is asked. */
const CLAUDE_ENV_FINE = /^ANTHROPIC_(MODEL|SMALL_FAST_MODEL|SMALL_FAST_MODEL_AWS_REGION|DEFAULT_[A-Z]+_MODEL|LOG)$/;

/**
 * Settings that make a harness use another credential than the sign-in in its folder. Settings are shared, so
 * one of these reaches every account, and the sign-in that was checked is then not the one that is used.
 * Settings that are there and can't be read count too: what can't be read can't be shown to name none.
 */
export function signInSettings(harness: string, folder: string, keys: readonly string[], file?: string): string[] {
  const found: string[] = [];
  if (harness === "claude") {
    const text = settingsText(join(folder, file ?? "settings.json"));
    if (text === null) return [];
    let settings: unknown;
    try {
      settings = JSON.parse(text ?? "{");
    } catch {
      return [UNREADABLE];
    }
    if (plain(settings) !== settings) return [UNREADABLE];
    // What is set for a session is a list of names with values. Anything else there is damage.
    const set = (settings as Record<string, unknown>).env;
    if (set !== undefined && set !== null && plain(set) !== set) return [UNREADABLE];
    for (const key of ["apiKeyHelper", "awsCredentialExport", "awsAuthRefresh", "gcpAuthRefresh"]) {
      const value = plain(settings)[key];
      if (value !== undefined && value !== null && value !== "") found.push(key);
    }
    for (const key of ["forceLoginMethod", "forceLoginOrgUUID"]) {
      const value = plain(settings)[key];
      if (value !== undefined && value !== null && value !== "") found.push(key);
    }
    for (const name of Object.keys(plain(plain(settings).env))) {
      // Anything Anthropic's own that is not a choice of model, and every way to another cloud's sign-in.
      const other = (/^ANTHROPIC_/.test(name) && !CLAUDE_ENV_FINE.test(name)) || /^CLAUDE_CODE_USE_/.test(name) || /^CLAUDE_CODE_SKIP_[A-Z_]*AUTH$/.test(name) || name === "AWS_BEARER_TOKEN_BEDROCK";
      if (keys.includes(name) || other) found.push(`env.${name}`);
    }
  }
  if (harness === "codex") {
    const text = settingsText(join(folder, file ?? "config.toml"));
    if (text === null) return found;
    const toml = text === undefined ? null : readToml(text);
    if (!toml) return [UNREADABLE];
    for (const entry of toml) found.push(...codexElsewhere(entry));
  }
  return [...new Set(found)];
}

/** What one setting of Codex says about where its sign-in comes from or goes to. Empty: nothing. */
function codexElsewhere(entry: TomlEntry): string[] {
  const whole = [...entry.table, ...entry.key];
  // Anything said about the provider Codex signs in to changes where that sign-in goes: in a table of its own,
  // with dots, or in braces.
  if (whole[0] === "model_providers" && whole[1] === "openai") return ["model_providers.openai"];
  if (entry.table.length > 0 || entry.key.length !== 1) return [];
  const key = entry.key[0]!;
  if (key === "model_provider" && meant(entry.value) !== "openai") return [key];
  if (CODEX_ELSEWHERE.has(key)) return [key];
  // Kept in the system's keyring, the sign-in is not the one in this folder.
  if (key === "cli_auth_credentials_store" && meant(entry.value) !== "file") return [key];
  return [];
}

/** Whether an account's folder reaches the usual folder's conversations: what a move to that account resumes. */
export function sharesConversations(harness: string, hub: string, home: string): boolean {
  const name = CONVERSATIONS[harness];
  if (!name) return false;
  // Conversations are kept in a folder. A file or a link to nowhere under that name keeps none.
  if (!isFolder(join(hub, name))) return false;
  if (real(hub) === real(home)) return true;
  return existsSync(join(home, name)) && real(join(home, name)) === real(join(hub, name));
}

/**
 * The same for an account's own folder, and for what its next start would link into it: settings it doesn't have
 * yet come from the usual folder at that start, so they count before the start and not after it.
 */
export function signInSettingsFor(harness: string, home: string, hub: string, keys: readonly string[], machineDir?: string): string[] {
  return [...new Set(settingsRead(harness, home, hub, keys, machineDir).flatMap((one) => one.found))];
}

/** What each settings file that counts for an account's folder says, file by file. */
function settingsRead(harness: string, home: string, hub: string, keys: readonly string[], machineDir?: string): { file: string; found: string[] }[] {
  const name = harness === "codex" ? "config.toml" : "settings.json";
  let own = signInSettings(harness, home, keys);
  // The account's link to the usual settings, where the usual folder has none: there are no settings, and none
  // can come to life but the ones a harness writes there itself.
  if (own.includes(UNREADABLE) && kind(join(home, name)) === "link" && leadsTo(join(home, name), join(hub, name)) && settingsText(join(hub, name)) === null) own = [];
  // Settings it doesn't have yet come at its next start. So do settings behind a link that leads nowhere yet.
  const coming = real(home) !== real(hub) && (kind(join(home, name)) === "none" || own.includes(UNREADABLE)) && (SHARED[harness] ?? []).some((one) => one.name === name) ? signInSettings(harness, hub, keys) : [];
  // What is set for the whole machine counts whatever the account's own settings are, or are not.
  const machine = harness === "codex" ? codexMachineRead(machineDir) : [];
  return [{ file: join(home, name), found: own }, { file: join(hub, name), found: coming }, ...machine];
}

/**
 * The settings files a start would read that can't be read, so that a refusal names the file to mend and not
 * another one: the account's own, the usual folder's, the machine's, and the ones of the project it starts in.
 */
export function unreadableSettings(harness: string, home: string, hub: string, keys: readonly string[], cwd?: string, machineDir?: string): string[] {
  const all = [...settingsRead(harness, home, hub, keys, machineDir), ...(cwd ? projectRead(harness, cwd, keys) : [])];
  // Where it really is: an account's settings are a link to the usual ones, and the file to mend is said once.
  return [...new Set(all.filter((one) => one.found.includes(UNREADABLE)).map((one) => real(one.file)))];
}

/**
 * The same in the folder a peer starts in: a project can carry settings of its own, and a key or a helper set
 * there is used whatever account was named. Claude reads them from the folder it starts in and from the folders
 * above it, up to the project's top. Codex takes neither a provider nor a sign-in from a project's settings, so
 * there is nothing to look for.
 */
export function projectSignInSettings(harness: string, cwd: string, keys: readonly string[]): string[] {
  return [...new Set(projectRead(harness, cwd, keys).flatMap((one) => one.found))];
}

function projectRead(harness: string, cwd: string, keys: readonly string[]): { file: string; found: string[] }[] {
  if (harness !== "claude") return [];
  // Where the folder really is: a shortcut to it lies somewhere else, with other folders above it.
  const start = real(resolve(cwd));
  // The top of the project is where its own history is kept. A folder that lies in no project is one by itself:
  // what stands above it, as somebody's home folder, is not its project.
  const folders = [start];
  for (let folder = start, up = 0; up < 24 && kind(join(folder, ".git")) === "none"; up++) {
    const above = dirname(folder);
    if (above === folder) {
      folders.length = 1;
      break;
    }
    folders.push(above);
    folder = above;
  }
  return folders.flatMap((folder) => ["settings.json", "settings.local.json"].map((file) => ({ file: join(folder, ".claude", file), found: signInSettings(harness, join(folder, ".claude"), keys, file) })));
}

/**
 * What is set for the whole machine about where Codex keeps its sign-in. Somebody who runs the machine can make
 * that the system's keyring, whatever an account's own settings say: then the sign-in in its folder is not the
 * one that is used.
 */
export function codexMachineSettings(dir = "/etc/codex"): string[] {
  return codexMachineRead(dir).flatMap((one) => one.found);
}

function codexMachineRead(dir = "/etc/codex"): { file: string; found: string[] }[] {
  const read: { file: string; found: string[] }[] = [];
  for (const file of ["requirements.toml", "managed_config.toml"]) {
    const text = settingsText(join(dir, file));
    if (text === null) continue;
    const toml = text === undefined ? null : readToml(text);
    read.push({ file: join(dir, file), found: toml ? toml.flatMap((entry) => codexElsewhere(entry).map((what) => `${what} in ${join(dir, file)}`)) : [UNREADABLE] });
  }
  return read;
}

/**
 * Codex asks once whether the hooks in its folder may run, and keeps the answer in its settings under the
 * folder's own path. An account's folder has the same hooks file, by link, under another path: without more,
 * Codex asks again there, and a tab opened for the account stops at that question with nobody to answer it.
 *
 * So the answer the person gave for the usual folder is said again for the account's. Only an answer that is
 * there, for the very same file, with the same mark of what the file held when it was allowed: a hook that was
 * changed since is asked about again, in both. Returns how many answers were written.
 */
export function carryCodexHooks(home: string, hub: string): number {
  const same = (name: string): boolean => {
    try {
      return lstatSync(join(home, name)).isSymbolicLink() && realpathSync(join(home, name)) === realpathSync(join(hub, name));
    } catch {
      return false;
    }
  };
  if (!same("hooks.json") || !same("config.toml")) return 0;
  let path: string;
  try {
    path = realpathSync(join(hub, "config.toml"));
  } catch {
    return 0;
  }
  // Codex names a hook by the path it was given, and a path can be given either way round a link.
  const paths = (folder: string): string[] => [...new Set([join(folder, "hooks.json"), join(real(folder), "hooks.json")])];
  const plain = (word: string): boolean => !/["\\\n\r]/.test(word);
  if (![...paths(home), ...paths(hub)].every(plain)) return 0;
  let written = 0;
  // One writer of the usual settings at a time: two accounts started in the same moment would each write the
  // file as it was before the other's answer, and one of the two answers would be gone.
  locked(dirname(path), () => {
    let text: string;
    let mode: number;
    try {
      text = readFileSync(path, "utf8");
      mode = statSync(path).mode & 0o777;
    } catch {
      return;
    }
    const lines = text.split("\n");
    const tables = new Map<string, { at: number; hash?: string; hashAt?: number }>();
    let open: { at: number; hash?: string; hashAt?: number } | null = null;
    lines.forEach((line, at) => {
      if (/^\s*\[/.test(line)) {
        const named = /^\[hooks\.state\."([^"\\]+)"\]\s*$/.exec(line);
        open = named ? { at } : null;
        if (named && open) tables.set(named[1]!, open);
        return;
      }
      const hash = /^trusted_hash\s*=\s*"([^"\\]+)"\s*$/.exec(line);
      if (open && hash) {
        open.hash = hash[1]!;
        open.hashAt = at;
      }
    });
    // What each of the account's names for a hook is to say, worked out before a line is changed: the usual
    // folder can be spelled two ways, and where the two say different things the later one is what stands.
    const want = new Map<string, string>();
    for (const from of paths(hub)) {
      for (const [key, table] of tables) {
        if (!key.startsWith(`${from}:`) || !table.hash) continue;
        for (const to of paths(home)) want.set(`${to}${key.slice(from.length)}`, table.hash);
      }
    }
    const added: string[] = [];
    let changed = 0;
    for (const [name, hash] of want) {
      const there = tables.get(name);
      if (there?.hash === hash) continue;
      if (there && there.hashAt !== undefined) lines[there.hashAt] = `trusted_hash = "${hash}"`;
      else if (there) lines[there.at] = `${lines[there.at]}\ntrusted_hash = "${hash}"`;
      else added.push(`[hooks.state."${name}"]\ntrusted_hash = "${hash}"`);
      changed++;
    }
    if (changed === 0) return;
    const body = lines.join("\n").replace(/\n*$/, "\n") + added.map((one) => `\n${one}\n`).join("");
    const beside = `${path}.rex-agents-${process.pid}`;
    try {
      writeFileSync(beside, body, { mode });
      renameSync(beside, path);
      written = changed;
    } catch {
      try {
        rmSync(beside, { force: true });
      } catch {
        // Nothing was changed, and nothing is left behind that matters.
      }
    }
  });
  return written;
}
