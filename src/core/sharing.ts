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
  const report: ShareReport = { harness, hub, home, shared: [], made: [], own: [], diverged: [], absent: [] };
  const names = SHARED[harness] ?? [];
  // Without the usual folder there is nothing to share with, and without the account's there is nowhere to link.
  if (names.length === 0 || !isFolder(hub) || !isFolder(home) || real(hub) === real(home)) return report;
  const before = recorded(home);
  for (const one of names) {
    const target = join(hub, one.name);
    const link = join(home, one.name);
    const there = kind(link);
    if (there === "link") {
      if (leadsTo(link, target)) report.shared.push(one.name);
      else report.own.push(one.name);
      continue;
    }
    if (there === "real") {
      (before.includes(one.name) ? report.diverged : report.own).push(one.name);
      continue;
    }
    if (kind(target) === "none") {
      if (!one.dir) {
        report.absent.push(one.name);
        continue;
      }
      if (!opts.dry) mkdirSync(target, { mode: 0o700 });
    }
    if (!opts.dry) {
      try {
        symlinkSync(target, link);
      } catch (err) {
        // Two launches at once: the other one made it. Anything else is said by whoever called.
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !leadsTo(link, target)) throw err;
      }
    }
    report.shared.push(one.name);
    report.made.push(one.name);
  }
  if (!opts.dry && (report.made.length > 0 || before.some((name) => !report.shared.includes(name) && !report.diverged.includes(name)))) {
    // What was linked once and is its own now stays on the record: that is how "written over" is told from "its own".
    record(home, [...report.shared.filter((name) => before.includes(name) || report.made.includes(name)), ...report.diverged]);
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
    let same = false;
    try {
      same = statSync(mine).isFile() && statSync(theirs).isFile() && readFileSync(mine).equals(readFileSync(theirs));
    } catch {
      same = false;
    }
    if (!same) {
      out.differs.push(name);
      continue;
    }
    rmSync(mine);
    symlinkSync(theirs, mine);
    out.mended.push(name);
  }
  return out;
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;

function plain(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A server that carries a key of its own is not copied: a key belongs where somebody put it. */
function carriesKey(server: Record<string, unknown>): boolean {
  if (Object.keys(plain(server.headers)).length > 0) return true;
  if (Object.keys(plain(server.env)).some((name) => SECRET_NAME.test(name))) return true;
  const url = typeof server.url === "string" ? server.url : "";
  return /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(url) || url.includes("?");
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
  writeFileSync(accountNote, JSON.stringify(note, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return seeded;
}

/**
 * Settings that make a harness use another credential than the sign-in in its folder. Settings are shared, so
 * one of these reaches every account, and the sign-in that was checked is then not the one that is used.
 */
export function signInSettings(harness: string, folder: string, keys: readonly string[]): string[] {
  const found: string[] = [];
  if (harness === "claude") {
    let settings: Record<string, unknown>;
    try {
      settings = plain(JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")));
    } catch {
      return [];
    }
    for (const key of ["apiKeyHelper", "awsCredentialExport", "awsAuthRefresh"]) {
      if (settings[key] !== undefined && settings[key] !== null && settings[key] !== "") found.push(key);
    }
    for (const name of Object.keys(plain(settings.env))) {
      if (keys.includes(name) || name === "ANTHROPIC_BASE_URL") found.push(`env.${name}`);
    }
  }
  if (harness === "codex") {
    let text: string;
    try {
      text = readFileSync(join(folder, "config.toml"), "utf8");
    } catch {
      return [];
    }
    // Only what stands before the first table is a setting of Codex as a whole.
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const match = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*(#.*)?$/.exec(line);
      if (!match) continue;
      const [, key, value] = match;
      if (key === "model_provider" && !/^["']openai["']$/.test(value!)) found.push(key);
      if (key === "profile" || key === "openai_base_url" || key === "chatgpt_base_url") found.push(key!);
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
