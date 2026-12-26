import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { arch, availableParallelism, cpus, homedir, hostname, loadavg, platform, release, totalmem, freemem } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import { getUserConfigPath, isExecutableFile } from "../adapters/helpers.js";
import type { RexClient } from "../rex/client.js";
import { ensurePrivateDir, readJsonIfExists, withFileMutex, writePrivateJson } from "../rex/state.js";
import { quotable, redactSecrets, sanitizeSingleLine } from "../security/redact.js";
import { discoverAgents } from "./discovery.js";
import { askAgy, askClaude, askCodex, type PlanUsage, type SignIn } from "./plan-usage.js";

export const PURPOSE_CHARS = 160;
const GB = 1024 ** 3;

/** How many agents there are in each state. Who they are and where they work is what `list` shows, with its own permission. */
export interface AgentCounts {
  working: number;
  waiting: number;
  stopped: number;
  quiet: number;
  unknown: number;
}

/** What one machine says about itself. A field is null when the machine couldn't tell. */
export interface MachineReport {
  version: 1;
  takenAt: string;
  /** "full" from rex-agents there, "basic" from a few shell commands when it is missing, older or too slow. */
  detail: "full" | "basic";
  toolVersion: string | null;
  name: string;
  /** Written by a person there, or by whoever took the machine over. */
  purpose: string;
  os: string;
  arch: string;
  cores: number | null;
  /** Average number of programs that wanted a core over the last minute. */
  load: number | null;
  memoryGb: { free: number; total: number } | null;
  diskFreeGb: number | null;
  notes: string[];
  /** Empty when none was found, null when nothing could look for one. */
  gpus: Array<{ name: string; freeGb: number | null }> | null;
  power: { onBattery: boolean; percent: number | null } | null;
  tools: string[];
  /**
   * How each installed harness starts there, so a peer can be opened on that machine without guessing: a program, and
   * the script it runs when the harness is one, as in ["/usr/bin/node", "/opt/pi/cli.js"].
   */
  harnesses: Record<string, string[]>;
  agents: AgentCounts | null;
  /** Only when asked for one machine: these take a few seconds to find out. */
  signIns: SignIn[] | null;
  usage: PlanUsage[] | null;
  project: { found: boolean; folder: string | null } | null;
}

export const IN_WINDOWS = "Linux inside Windows";
const WINDOWS_DISK = "disk is limited by the Windows drive";
const SIGN_INS = ["claude", "codex", "agy", "github", "aws"];
/** The agents rex-agents knows itself. */
export const AGENTS = ["claude", "codex", "agy", "pi", "opencode", "aider"];
const CARD_WORDS = new Set("NVIDIA GeForce Quadro Tesla TITAN RTX GTX Ti Super SUPER Laptop GPU with Max-Q Design Generation Ada Lovelace Blackwell Server Workstation Edition Mobile PCIe Apple Pro Max Ultra AMD Radeon Intel Arc Graphics X Xp".split(" "));
const PLAN_WORDS = new Set("Gemini Claude GPT and Pro Flash other".split(" "));

const TOOLS = [
  "claude", "codex", "agy", "pi", "opencode", "aider", "git", "gh", "node", "pnpm", "bun", "python3", "uv", "go", "cargo", "java", "ruby",
  "docker", "podman", "kubectl", "terraform", "aws", "gcloud", "az", "psql", "redis-server", "ffmpeg", "xcodebuild", "swift", "nvidia-smi", "ollama",
];

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function ask(command: string, args: string[], timeout = 3_000): Promise<string> {
  return new Promise((done) => {
    execFile(command, args, { encoding: "utf8", timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => done(err ? "" : stdout)).stdin?.end();
  });
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function freeDisk(path: string): number | null {
  try {
    const disk = statfsSync(path);
    return round((disk.bavail * disk.bsize) / GB);
  } catch {
    return null;
  }
}

export function memoryFromMeminfo(text: string): { free: number; total: number } | null {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? NaN) * 1024;
  const free = kb("MemAvailable");
  const total = kb("MemTotal");
  return Number.isFinite(free) && Number.isFinite(total) ? { free: round(free / GB), total: round(total / GB) } : null;
}

/** What macOS itself calls used: programs' own memory, what the system holds and what is compressed. The rest can be had. */
export function memoryFromVmStat(text: string, totalBytes: number): { free: number; total: number } | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? NaN);
  const pages = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? NaN);
  const own = Math.max(0, pages("Anonymous pages") - pages("Pages purgeable"));
  const used = (own + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
  return Number.isFinite(used) ? { free: round(Math.max(0, totalBytes - used) / GB), total: round(totalBytes / GB) } : null;
}

export function gpusFromNvidia(text: string): NonNullable<MachineReport["gpus"]> {
  return text.split("\n").flatMap((line) => {
    const [name, free] = line.split(",").map((part) => part.trim());
    // Without a second column it is a message, such as "No devices were found".
    if (!name || free === undefined) return [];
    const mb = Number(/^(\d+)/.exec(free ?? "")?.[1] ?? NaN);
    return [{ name, freeGb: Number.isFinite(mb) ? round(mb / 1024) : null }];
  });
}

/** "Ubuntu 26.04" from os-release: its ID is one plain word and its VERSION_ID a number. */
export function linuxName(text: string): string {
  const field = (key: string) => new RegExp(`^${key}=["']?([^"'\\n]*)`, "m").exec(text)?.[1]?.trim() ?? "";
  const id = field("ID") || "linux";
  return `${id[0]!.toUpperCase()}${id.slice(1)} ${field("VERSION_ID")}`.trim();
}

export function linuxPower(folder = "/sys/class/power_supply"): MachineReport["power"] {
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    // No such folder, no batteries.
  }
  const read = (name: string, file: string) => readText(join(folder, name, file)).trim();
  // A mouse or keyboard has a battery too, and says so in "scope".
  const batteries = names.filter((name) => read(name, "type") === "Battery" && read(name, "scope") !== "Device");
  if (!batteries.length) return null;
  const plugs = names.filter((name) => /^(?:Mains|USB)$/.test(read(name, "type"))).map((name) => read(name, "online"));
  const left = batteries.map((name) => Number(read(name, "capacity") || NaN)).filter(Number.isFinite);
  return {
    onBattery: batteries.some((name) => /^discharging$/i.test(read(name, "status"))) || (plugs.length > 0 && !plugs.includes("1")),
    percent: left.length ? Math.round(left.reduce((sum, one) => sum + one, 0) / left.length) : null,
  };
}

async function system(): Promise<Pick<MachineReport, "os" | "memoryGb" | "diskFreeGb" | "notes" | "gpus" | "power">> {
  const notes: string[] = [];
  let diskFreeGb = freeDisk(homedir());
  if (platform() === "darwin") {
    const [version, memory, battery] = await Promise.all([
      ask("/usr/bin/sw_vers", ["-productVersion"]),
      ask("/usr/bin/vm_stat", []),
      ask("/usr/bin/pmset", ["-g", "batt"]),
    ]);
    const percent = Number(/(\d+)%/.exec(battery)?.[1] ?? NaN);
    return {
      os: `macOS ${version.trim()}`.trim(),
      memoryGb: memoryFromVmStat(memory, totalmem()),
      diskFreeGb,
      notes,
      // The graphics cores of an Apple chip share its memory.
      gpus: arch() === "arm64" ? [{ name: cpus()[0]?.model ?? "Apple chip", freeGb: null }] : null,
      power: Number.isFinite(percent) ? { onBattery: /Battery Power/.test(battery), percent } : null,
    };
  }
  if (platform() !== "linux") {
    return { os: `${platform() === "win32" ? "Windows" : platform()} ${/^[\d.]+/.exec(release())?.[0] ?? ""}`.trim(), memoryGb: { free: round(freemem() / GB), total: round(totalmem() / GB) }, diskFreeGb, notes, gpus: null, power: null };
  }
  const wsl = /microsoft/i.test(release());
  const smi = wsl && existsSync("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : "nvidia-smi";
  // No answer from a card's own program isn't the same as no card.
  const hasSmi = smi !== "nvidia-smi" || onPath(process.env).includes(smi);
  const nvidia = hasSmi ? await ask(smi, ["--query-gpu=name,memory.free", "--format=csv,noheader"]) : "";
  if (wsl) {
    // Linux inside Windows sees a disk that can grow far beyond the Windows drive it lies on.
    notes.push(IN_WINDOWS);
    const windows = freeDisk("/mnt/c");
    if (windows !== null && (diskFreeGb === null || windows < diskFreeGb)) {
      diskFreeGb = windows;
      notes.push(WINDOWS_DISK);
    }
  }
  return {
    os: linuxName(readText("/etc/os-release")),
    memoryGb: memoryFromMeminfo(readText("/proc/meminfo")),
    diskFreeGb,
    notes,
    gpus: hasSmi && !gpusFromNvidia(nvidia).length ? null : gpusFromNvidia(nvidia),
    power: linuxPower(),
  };
}

function onPath(env: NodeJS.ProcessEnv): string[] {
  const folders = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const endings = platform() === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  return TOOLS.filter((tool) => folders.some((folder) => endings.some((ending) => isExecutableFile(join(folder, tool + ending)))));
}

/** Logins other tools keep, by name. Only whether a file is there or names a service, never what else it holds. */
function otherSignIns(env: NodeJS.ProcessEnv, tools: readonly string[]): SignIn[] {
  const config = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const found: SignIn[] = [];
  if (tools.includes("gh") && /^[^\s#][^\s]*:\s*$/m.test(readText(join(env.GH_CONFIG_DIR?.trim() || join(config, "gh"), "hosts.yml")))) found.push({ name: "github" });
  if (tools.includes("aws")) {
    const names = new Set<string>();
    for (const file of [env.AWS_CONFIG_FILE?.trim() || join(homedir(), ".aws", "config"), env.AWS_SHARED_CREDENTIALS_FILE?.trim() || join(homedir(), ".aws", "credentials")]) {
      for (const [, name] of readText(file).matchAll(/^\[(?:profile\s+)?([^\]]+)\]/gm)) if (!/^(sso-session|services|plugins)\b/.test(name!)) names.add(name!.trim());
    }
    // Sessions expire, and only a request to AWS would tell.
    if (names.size) found.push({ name: "aws", detail: `${names.size} profile${names.size === 1 ? "" : "s"} set up, sign-in not checked` });
  }
  return found;
}

// These treat Team/App and team/app as one. Elsewhere they can be two.
const ANY_CASE = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

/** The name of a repository, the same for every way to write its address, and without any login in it. */
export function repositoryKey(remote: string): string | null {
  const text = remote.trim();
  let host = "";
  let path = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      // Another port is another server. 22 is what ssh uses anyway.
      host = url.hostname + (url.port && !(url.protocol.includes("ssh") && url.port === "22") ? `:${url.port}` : "");
      path = url.pathname;
    } catch {
      return null;
    }
  } else {
    const match = /^(?:[^@:/\s]+@)?([^@:/\s\\]{2,}):(?!\\)([^\s@]+)$/.exec(text) ?? /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/([^\s@]+)$/i.exec(text);
    if (match) [host, path] = [match[1]!, match[2]!];
  }
  host = host.toLowerCase();
  // On a plain SSH server ":srv/app" is below the home folder and ":/srv/app" isn't.
  const fromRoot = !text.includes("://") && path.startsWith("/") && !ANY_CASE.has(host);
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (path && fromRoot) path = `/${path}`;
  return host && path ? `${host}/${ANY_CASE.has(host) ? path.toLowerCase() : path}` : null;
}

/** Stands for a repository when another machine is asked about it, so the question doesn't name it. */
export function projectMark(salt: string, key: string): string {
  return createHash("sha256").update(`${salt}:project:${key}`).digest("hex").slice(0, 32);
}

/** The address of a checkout's origin, read from its files: starting git for every folder takes too long on a busy machine. */
function originOf(folder: string): string | null {
  let git = join(folder, ".git");
  const link = /^gitdir:\s*(.+)$/m.exec(readText(git))?.[1];
  if (link) git = resolve(folder, link.trim());
  const common = readText(join(git, "commondir")).trim();
  const config = readText(join(common ? resolve(git, common) : git, "config"));
  const origin = /^\s*\[remote "origin"\]\s*$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m.exec(config)?.[1] ?? "";
  return /^\s*url\s*=\s*(.+)$/m.exec(origin)?.[1]?.trim() ?? null;
}

const NOT_PROJECTS = new Set(["node_modules", "Library", "Applications", "snap", "go", "venv", "__pycache__"]);
// macOS asks the person before a program may read these.
const PRIVATE_ON_MAC = new Set(["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]);

/** Looks where agents work, then through the home folder four levels deep, for at most a second and a half. Null when that wasn't enough. */
export function findProject(salt: string, mark: string, places: readonly string[], home = homedir(), limitMs = 1_500): { found: boolean; folder: string | null } | null {
  const isIt = (folder: string) => {
    const key = repositoryKey(originOf(folder) ?? "");
    return key !== null && projectMark(salt, key) === mark;
  };
  for (const place of new Set(places)) {
    for (let folder = place; dirname(folder) !== folder; folder = dirname(folder)) {
      if (!existsSync(join(folder, ".git"))) continue;
      if (isIt(folder)) return { found: true, folder };
      break;
    }
  }
  const until = Date.now() + limitMs;
  let level = [home];
  for (let depth = 0; depth <= 4 && level.length; depth++) {
    const next: string[] = [];
    for (const folder of level) {
      if (Date.now() >= until) return null;
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      if (entries.some((entry) => entry.name === ".git")) {
        if (isIt(folder)) return { found: true, folder };
        // Another project. Its own folders would only use up the time. A home folder can be one too, and holds the rest.
        if (folder !== home) continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_PROJECTS.has(entry.name)) continue;
        if (folder === home && platform() === "darwin" && PRIVATE_ON_MAC.has(entry.name)) continue;
        next.push(join(folder, entry.name));
      }
    }
    level = next;
  }
  return { found: false, folder: null };
}

/** Who works here: how many, and where to look for a project. No count when a pane didn't answer, null when Rex can't be asked. */
export function localAgents(rex: RexClient, registry: AdapterRegistry, env: NodeJS.ProcessEnv = process.env): { counts: AgentCounts | null; folders: string[] } | null {
  try {
    const { agents, unreadPanes } = discoverAgents(rex, registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, resolveScreenUuid: false, env });
    if (unreadPanes) return { counts: null, folders: agents.map((agent) => agent.cwd).filter((folder) => folder.startsWith("/")) };
    const count = (...states: string[]) => agents.filter((agent) => states.includes(agent.state)).length;
    return {
      counts: { working: count("working"), waiting: count("blocked"), stopped: count("error"), quiet: count("idle", "done"), unknown: count("unknown") },
      folders: agents.map((agent) => agent.cwd).filter((folder) => folder.startsWith("/")),
    };
  } catch {
    return null;
  }
}

/** The repository this command runs in. */
export function currentProject(): string | null {
  return repositoryKey(spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", timeout: 2000 }).stdout ?? "");
}

export function machineCardPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(getUserConfigPath(env)), "machine.json");
}

function ownName(): string {
  return hostname().replace(/\.local$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
}

export function readCard(env: NodeJS.ProcessEnv = process.env): { name: string; purpose: string } {
  return { name: ownName(), purpose: quotable(readJsonIfExists<{ purpose?: unknown }>(machineCardPath(env))?.purpose, PURPOSE_CHARS) };
}

export async function describeMachine(purpose: string, env: NodeJS.ProcessEnv = process.env): Promise<{ name: string; purpose: string }> {
  if (redactSecrets(purpose) !== purpose) {
    throw new Error("That text looks like it holds a secret. Every machine that can reach this one can read it.");
  }
  if (quotable(purpose, 1000).length > PURPOSE_CHARS) {
    throw new Error(`Keep it to one line of ${PURPOSE_CHARS} characters: every agent reads it.`);
  }
  const path = machineCardPath(env);
  ensurePrivateDir(dirname(path));
  await withFileMutex(`${path}.lock`, () => writePrivateJson(path, { ...readJsonIfExists<Record<string, unknown>>(path), purpose: quotable(purpose, PURPOSE_CHARS) }));
  return readCard(env);
}

export interface DescribeOptions {
  registry: AdapterRegistry;
  toolVersion: string;
  agents: () => ReturnType<typeof localAgents>;
  /** Also who is signed in and what is left of each plan. */
  full?: boolean;
  /** New for every look around. Marks for logins and the project hold only together with it. */
  salt?: string;
  /** What `projectMark` made of the repository to look for. */
  project?: string;
  env?: NodeJS.ProcessEnv;
}

function startable(opts: DescribeOptions): Record<string, string[]> {
  return Object.fromEntries(opts.registry.list().flatMap((adapter) => {
    const found = adapter.capabilities.interactiveTui ? adapter.resolveBinary(opts.env ?? process.env) : null;
    return found ? [[adapter.id, [found.executable, ...found.prefixArgs]] as const] : [];
  }));
}

/** This machine, in its own words. Reads only. */
export async function readThisMachine(opts: DescribeOptions): Promise<MachineReport> {
  const env = opts.env ?? process.env;
  const salt = opts.salt ?? "";
  const tools = onPath(env);
  const agents = opts.agents();
  const binary = (id: string) => opts.registry.get(id)?.resolveBinary(env);
  const signIns = async () => {
    const [claude, codex, agy] = [binary("claude"), binary("codex"), binary("agy")];
    const [one, two, three] = await Promise.all([
      claude ? askClaude(claude, salt, env) : undefined,
      codex ? askCodex(codex, salt, env) : undefined,
      agy ? askAgy(agy, env) : undefined,
    ]);
    return {
      signIns: [one, two?.signIn, three?.signIn, ...otherSignIns(env, tools)].filter((x): x is SignIn => Boolean(x)),
      usage: [...(two?.usage ?? []), ...(three?.usage ?? [])],
    };
  };
  const [facts, logins] = await Promise.all([system(), opts.full ? signIns() : { signIns: null, usage: null }]);
  return {
    version: 1,
    takenAt: new Date().toISOString(),
    detail: "full",
    toolVersion: opts.toolVersion,
    ...readCard(env),
    ...facts,
    arch: arch(),
    cores: availableParallelism(),
    // Windows has no such figure, and Node says 0 there.
    load: platform() === "win32" ? null : round(loadavg()[0] ?? 0),
    tools,
    harnesses: startable(opts),
    agents: agents?.counts ?? null,
    ...logins,
    project: opts.project ? findProject(salt, opts.project, agents?.folders ?? []) : null,
  };
}

/**
 * The same, in a process of its own. Asking Rex about every pane here blocks for seconds when this machine is busy,
 * and the other machines shouldn't have to wait for that.
 */
export async function readThisMachineApart(opts: DescribeOptions & { cli: string }): Promise<MachineReport> {
  const args = [opts.cli, "hosts", "--here", "--json", ...(opts.full ? ["--full"] : []), ...(opts.salt ? ["--salt", opts.salt] : [])];
  const text = await new Promise<string>((done) => {
    execFile(process.execPath, args, { env: opts.env ?? process.env, encoding: "utf8", timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => done(stdout)).stdin?.end();
  });
  try {
    const report = checkReport(JSON.parse(text));
    // Its own harnesses, custom ones included, are known here without asking.
    if (report?.detail === "full") return { ...report, harnesses: startable(opts) };
  } catch {
    // Said below.
  }
  // It took too long or failed, so only what can't make this process wait as well.
  return {
    version: 1, takenAt: new Date().toISOString(), detail: "basic", toolVersion: opts.toolVersion, ...readCard(opts.env), os: ({ darwin: "macOS", win32: "Windows" } as Record<string, string>)[platform()] ?? "Linux",
    arch: arch(), cores: availableParallelism(), load: platform() === "win32" ? null : round(loadavg()[0] ?? 0), memoryGb: null, diskFreeGb: null, notes: [], gpus: null,
    power: null, tools: [], harnesses: startable(opts), agents: null, signIns: null, usage: null, project: null,
  };
}

function line(value: unknown, chars: number): string {
  return typeof value === "string" ? sanitizeSingleLine(redactSecrets(sanitizeSingleLine(value.slice(0, 2_000), 2_000)), chars) : "";
}

function amount(value: unknown, most = 1e6): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= most ? value : null;
}

function list<T>(value: unknown, most: number, each: (item: Record<string, unknown>) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, most).flatMap((item) => {
    const kept = item && typeof item === "object" ? each(item as Record<string, unknown>) : null;
    return kept === null ? [] : [kept];
  });
}

const OS = /^[A-Za-z][A-Za-z-]{0,19}(?: \d[0-9.]{0,14})?$/;

// "4090", "M4", "80GB", "A100-SXM4-80GB", "6.3". Capitals and digits only, so no sentence fits.
const CODE = /^(?:[A-Z]{0,4}\d{1,5}(?:\.\d{1,2})?[A-Z]{0,2})(?:-(?:PCIE|HGX|[A-Z]{0,4}\d{1,5}[A-Z]{0,2})){0,3}$/;

/** Keeps the words that belong in such a name, and drops a sentence somebody put there. */
function vocabulary(value: unknown, words: ReadonlySet<string>): string {
  return line(value, 120).split(" ").filter((word) => words.has(word) || CODE.test(word)).slice(0, 10).join(" ");
}

/** Text that is shown as a fact has to look like one. */
function shaped(value: unknown, shape: RegExp): string {
  const text = line(value, 200);
  return shape.test(text) ? text : "";
}

/**
 * Another machine wrote this, and it may want to fool or steer the agent that reads it. Unknown fields are dropped,
 * numbers have to be numbers, and what is shown as a fact is made of known words. A folder is one an agent may put into a
 * command, so it holds nothing a shell would read. Only `purpose` is free text, and it is shown in quotes.
 */
export function checkReport(value: unknown): MachineReport | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) return null;
  const inside = (key: string) => (raw[key] && typeof raw[key] === "object" && !Array.isArray(raw[key]) ? (raw[key] as Record<string, unknown>) : null);
  const [memory, power, project, agents, harnesses] = [inside("memoryGb"), inside("power"), inside("project"), inside("agents"), inside("harnesses")];
  const free = amount(memory?.free);
  const total = amount(memory?.total);
  const taken = typeof raw.takenAt === "string" ? Date.parse(raw.takenAt) : NaN;
  const named = new Set<string>();
  const known = (items: unknown, words: readonly string[]) => (Array.isArray(items) ? words.filter((word) => items.includes(word)) : []);
  const states = ["working", "waiting", "stopped", "quiet", "unknown"] as const;
  // One missing count would read as "none".
  const counts = states.map((state) => amount(agents?.[state], 10_000));
  return {
    version: 1,
    takenAt: new Date(Number.isNaN(taken) ? Date.now() : taken).toISOString(),
    detail: raw.detail === "full" ? "full" : "basic",
    toolVersion: shaped(raw.toolVersion, /^\d+\.\d+\.\d+[A-Za-z0-9.+-]{0,20}$/) || null,
    name: shaped(raw.name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/),
    purpose: quotable(raw.purpose, PURPOSE_CHARS),
    os: shaped(raw.os, OS) || shaped(typeof raw.os === "string" ? /^(\S+) \S+$/.exec(raw.os)?.[1] : "", OS),
    arch: shaped(raw.arch, /^[A-Za-z0-9_]{1,16}$/).replace(/^(?:x86_64|amd64)$/, "x64").replace(/^aarch64$/, "arm64"),
    cores: amount(raw.cores, 10_000),
    load: amount(raw.load, 100_000),
    memoryGb: free !== null && total !== null && total > 0 && free <= total ? { free, total } : null,
    diskFreeGb: amount(raw.diskFreeGb, 1e7),
    notes: known(raw.notes, [IN_WINDOWS, WINDOWS_DISK]),
    gpus: list(raw.gpus, 8, (gpu) => ({ name: vocabulary(gpu.name, CARD_WORDS), freeGb: amount(gpu.freeGb, 10_000) })),
    power: typeof power?.onBattery === "boolean" ? { onBattery: power.onBattery, percent: amount(power.percent, 100) } : null,
    tools: known(raw.tools, TOOLS),
    // Started there without a shell. Still, only a plain full path is one.
    harnesses: Object.fromEntries(AGENTS.flatMap((id) => {
      const start = harnesses && Object.hasOwn(harnesses, id) ? harnesses[id] : undefined;
      const isPath = (part: unknown): part is string => typeof part === "string" && /^\/[A-Za-z0-9 ._@+:/-]{1,300}$/.test(part);
      return Array.isArray(start) && start.length > 0 && start.length <= 3 && start.every(isPath) ? [[id, start] as const] : [];
    })),
    agents: counts.includes(null) ? null : (Object.fromEntries(states.map((state, at) => [state, Math.round(counts[at]!)])) as unknown as AgentCounts),
    signIns: list(raw.signIns, 40, (login) => {
      if (typeof login.name !== "string" || !SIGN_INS.includes(login.name) || named.has(login.name)) return null;
      named.add(login.name);
      const detail = shaped(login.detail, /^(?:free|go|plus|pro|max|team|business|enterprise|edu|api|\d{1,4} profiles? set up, sign-in not checked)$/i);
      return {
        name: login.name,
        ...(detail ? { detail } : {}),
        ...(typeof login.account === "string" && /^[0-9a-f]{16}$/.test(login.account) ? { account: login.account } : {}),
      };
    }),
    usage: list(raw.usage, 12, (plan) => {
      const left = amount(plan.percentLeft, 100);
      const [first, ...group] = typeof plan.agent === "string" ? plan.agent.split(" ") : [];
      const agent = first === "agy" ? ["agy", vocabulary(group.join(" "), PLAN_WORDS) || "other"].join(" ") : first === "codex" || first === "claude" ? first : "";
      const window = shaped(plan.window, /^(?:current|daily|weekly|monthly|\d{1,3} (?:minutes|hours|days))$/);
      const resets = typeof plan.resetsAt === "string" ? Date.parse(plan.resetsAt) : NaN;
      return left === null || !agent || !window ? null : { agent, window, percentLeft: left, resetsAt: Number.isNaN(resets) ? null : new Date(resets).toISOString() };
    }),
    project: typeof project?.found === "boolean" ? { found: project.found, folder: shaped(project.folder, /^\/[A-Za-z0-9._@+/-]{1,199}$/) || null } : null,
  };
}
