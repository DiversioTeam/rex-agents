import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { basename, delimiter, dirname, join, posix } from "node:path";
import type { RexBlockProcess, RexProcessEntry } from "../rex/client.js";
import type { BlockInspectionSnapshot, ResolvedBinary } from "./types.js";

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "login", "-zsh", "-bash", "-fish"]);
const MULTIPLEXER_NAMES = new Set(["tmux", "zellij", "screen", "herdr"]);

const GENERIC_INTERPRETER_NAMES = new Set([
  "python",
  "pythonw",
  "pypy",
  "node",
  "nodejs",
  "bun",
  "deno",
  "tsx",
  "npx",
  "uv",
  "uvx",
  "ruby",
  "perl",
  "php",
  "java",
  "dotnet",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "env",
  "pwsh",
  "powershell",
  "lua",
  "luajit",
  "elixir",
  "erl",
  "rscript",
  "julia",
  "groovy",
  "scala",
  "swift",
]);

const VERSIONED_INTERPRETER_RE =
  /^(?:pythonw?|pypy|node(?:js)?|ruby|perl|php|java|lua|luajit|bash|zsh|sh)\d+(?:\.\d+)*[a-z]?$/;

export function isGenericInterpreterName(rawBase: string): boolean {
  const lower = rawBase.toLowerCase().replace(/\.exe$/, "");
  return GENERIC_INTERPRETER_NAMES.has(lower) || VERSIONED_INTERPRETER_RE.test(lower);
}

/**
 * Extract normalized exact executable/script paths reported by Rex for a process entry,
 * including path-valued `argv0` (e.g. `"/usr/bin/worker-stable"`), while excluding bare
 * command names so basename fallback only applies to genuinely name-only records.
 */
export function extractEntryExactPaths(entry: RexProcessEntry): string[] {
  const raw: Array<string | undefined> = [entry.script, entry.invoked_path, entry.path];
  const argv0Clean = entry.argv0?.trim().replace(/^-/, "");
  if (argv0Clean && argv0Clean.includes("/")) {
    raw.push(argv0Clean);
  }
  return raw
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => {
      const trimmed = v.trim();
      return trimmed.startsWith("/") ? posix.normalize(trimmed) : trimmed;
    });
}

/**
 * Match a Rex process entry against an explicitly configured remote or local binary override
 * (e.g. `REX_AGENTS_REMOTE_BIN_AIDER=/opt/bin/aider-stable` or `AIDER_CLI_PATH`).
 * Generic interpreter overrides (such as `python3.12`) are intentionally excluded here so
 * they cannot bypass script identity checks.
 */
export function matchesActiveBinaryOverride(
  entry: RexProcessEntry,
  snapshot: Pick<BlockInspectionSnapshot, "env" | "isRemoteHost">,
  adapterId: string,
  localEnvOverrideVar?: string,
): boolean {
  const env = snapshot.env ?? process.env;
  const rawOverride = snapshot.isRemoteHost
    ? env[getRemoteBinaryEnvVar(adapterId)]?.trim()
    : localEnvOverrideVar
      ? env[localEnvOverrideVar]?.trim()
      : undefined;
  if (!rawOverride) return false;
  const overrideBase = basename(rawOverride);
  if (isGenericInterpreterName(overrideBase)) return false;

  const isAbsOverride = rawOverride.startsWith("/");
  const normalizedOverride = isAbsOverride ? posix.normalize(rawOverride) : rawOverride;
  const allowedExactPaths = new Set<string>();
  if (isAbsOverride) {
    allowedExactPaths.add(normalizedOverride);
  }
  if (!snapshot.isRemoteHost) {
    try {
      const resolved = realpathSync(rawOverride);
      if (resolved && !isGenericInterpreterName(basename(resolved))) {
        allowedExactPaths.add(resolved.startsWith("/") ? posix.normalize(resolved) : resolved);
      }
    } catch {
      // Override path may not exist locally (e.g., synthetic test fixture).
    }
  }

  const entryPaths = extractEntryExactPaths(entry);

  if (allowedExactPaths.size > 0) {
    if (entryPaths.length > 0) {
      return entryPaths.some((p) => allowedExactPaths.has(p));
    }
    const entryName = basename((entry.argv0 || entry.name || "").replace(/^-/, ""));
    return entryName === overrideBase;
  }
  const entryName = basename((entry.invoked_path || entry.path || entry.argv0 || entry.name || "").replace(/^-/, ""));
  return entryName === overrideBase;
}

export function isShellProcessName(name?: string | null): boolean {
  if (!name) return false;
  return SHELL_NAMES.has(basename(name).toLowerCase());
}

export function isMultiplexerName(name: string): boolean {
  return MULTIPLEXER_NAMES.has(basename(name).toLowerCase());
}

export function hasNestedMultiplexer(proc: RexBlockProcess): boolean {
  const entries = [proc.foreground, ...(proc.ancestors ?? [])].filter(Boolean) as RexProcessEntry[];
  return entries.some((e) => extractProcessTokens(e).some(isMultiplexerName));
}

export function isSshForeground(proc: RexBlockProcess): boolean {
  const fgName = basename(proc.foreground?.name || "").toLowerCase();
  return fgName === "ssh" || fgName === "mosh-client";
}

/**
 * Extract candidate binary tokens for a Rex process entry in priority order:
 * `[script, invoked_path, path, argv0, name]`.
 */
export function extractProcessTokens(entry?: RexProcessEntry | null): string[] {
  if (!entry) return [];
  const raw = [entry.script, entry.invoked_path, entry.path, entry.argv0, entry.name].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const out: string[] = [];
  for (const item of raw) {
    out.push(item);
    out.push(basename(item).replace(/^-/, "").toLowerCase());
  }
  return out;
}

/**
 * Find the harness process in either `foreground` (idle or running built-in tools)
 * or `ancestors` (when the harness spawned a short-lived foreground subprocess like git/python).
 */
export function matchProcessInHierarchy(
  proc: RexBlockProcess,
  matcher: (tokens: string[], entry: RexProcessEntry) => boolean,
): { pid: number; isForegroundItself: boolean; foregroundChildName?: string } | null {
  if (hasNestedMultiplexer(proc)) return null;
  if (proc.foreground && matcher(extractProcessTokens(proc.foreground), proc.foreground)) {
    return { pid: proc.foreground.pid, isForegroundItself: true };
  }
  for (const anc of proc.ancestors ?? []) {
    if (matcher(extractProcessTokens(anc), anc)) {
      return {
        pid: anc.pid,
        isForegroundItself: false,
        foregroundChildName: proc.foreground?.name ? basename(proc.foreground.name) : undefined,
      };
    }
  }
  return null;
}

export function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function compareSemverDesc(a: string, b: string): number {
  const parse = (s: string): number[] => {
    const m = s.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
  }
  return b.localeCompare(a);
}

function wrapJsEntryIfNeeded(candidatePath: string): { executable: string; prefixArgs: string[] } {
  try {
    const resolved = realpathSync(candidatePath);
    if (resolved.endsWith(".js") || resolved.endsWith(".mjs") || resolved.endsWith(".cjs")) {
      return { executable: process.execPath, prefixArgs: [resolved] };
    }
  } catch {
    // Keep candidatePath as-is if realpath fails.
  }
  return { executable: candidatePath, prefixArgs: [] };
}

/**
 * Resolve a harness CLI executable to an absolute path without invoking an interactive shell
 * (completely immune to shell aliases like `alias pi='pnpm install'`).
 */
export function resolveHarnessBinary(opts: {
  binaryNames: readonly string[];
  envOverrideVar?: string;
  extraCandidates?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): ResolvedBinary | null {
  const env = opts.env ?? process.env;
  if (opts.envOverrideVar) {
    const explicit = env[opts.envOverrideVar]?.trim();
    if (explicit) {
      if (!explicit.startsWith("/")) return null;
      try {
        const bin = wrapJsEntryIfNeeded(explicit);
        if (bin.prefixArgs.length) {
          accessSync(explicit, constants.R_OK);
          if (!statSync(explicit).isFile()) return null;
        } else if (!isExecutableFile(explicit)) return null;
        return { ...bin, source: "env_override" };
      } catch {
        return null;
      }
    }
  }

  for (const candidate of opts.binaryNames) {
    if (candidate.startsWith("/") && isExecutableFile(candidate)) {
      return { ...wrapJsEntryIfNeeded(candidate), source: "standard_location" };
    }
  }
  const names = opts.binaryNames.filter(name => !name.includes("/"));

  // Check sibling of current Node binary first (mirrors @diversio/pi-cmux).
  const nodeSiblingDir = dirname(process.execPath);
  for (const name of names) {
    const sibling = join(nodeSiblingDir, name);
    if (existsSync(sibling) && isExecutableFile(sibling)) {
      return { ...wrapJsEntryIfNeeded(sibling), source: "sibling_node" };
    }
  }

  // Check current PATH directories directly (ignores shell aliases and cwd-relative entries).
  for (const dir of (env.PATH || "").split(delimiter).filter((d) => d.startsWith("/"))) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate) && isExecutableFile(candidate)) {
        return { ...wrapJsEntryIfNeeded(candidate), source: "path" };
      }
    }
  }

  // Check standard macOS/Linux user & package-manager locations.
  const home = homedir();
  const standardDirs = [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".bun", "bin"),
    join(home, ".cargo", "bin"),
    "/usr/bin",
  ];
  for (const candidate of opts.extraCandidates ?? []) {
    if (existsSync(candidate) && isExecutableFile(candidate)) {
      return { ...wrapJsEntryIfNeeded(candidate), source: "standard_location" };
    }
  }
  for (const dir of standardDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate) && isExecutableFile(candidate)) {
        return { ...wrapJsEntryIfNeeded(candidate), source: "standard_location" };
      }
    }
  }

  return null;
}

/**
 * Collect PID and all descendant PIDs (children, grandchildren, e.g. embedded language servers).
 */
export function collectProcessTreePids(rootPid: number): number[] {
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0 && seen.size < 32) {
    const cur = queue.shift()!;
    try {
      const out = execFileSync("pgrep", ["-P", String(cur)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 800,
      }).trim();
      for (const tok of out.split(/\s+/)) {
        const childPid = Number(tok);
        if (Number.isInteger(childPid) && childPid > 0 && !seen.has(childPid)) {
          seen.add(childPid);
          queue.push(childPid);
        }
      }
    } catch {
      // No children for `cur`.
    }
  }
  return [...seen];
}

/**
 * List open file paths for a process and its descendants on macOS (`lsof`) and Linux (`/proc/<pid>/fd`).
 */
export function listOpenFilesForProcessTree(rootPid: number): string[] {
  const pids = collectProcessTreePids(rootPid);
  const files = new Set<string>();

  if (platform() === "linux") {
    for (const pid of pids) {
      const fdDir = `/proc/${pid}/fd`;
      if (!existsSync(fdDir)) continue;
      try {
        for (const entry of readdirSync(fdDir)) {
          try {
            const target = readlinkSync(join(fdDir, entry));
            if (target.startsWith("/")) files.add(target);
          } catch {
            // FD closed mid-scan.
          }
        }
      } catch {
        // Permission or exited process.
      }
    }
    if (files.size > 0) return [...files];
  }

  try {
    const out = execFileSync("lsof", ["-Fn", "-p", pids.join(",")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    });
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("n/")) {
        files.add(line.slice(1));
      }
    }
  } catch {
    // lsof unavailable or process exited.
  }

  return [...files];
}

export function getUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdgConfig, "rex-agents", "config.json");
}

function encodeAdapterIdForEnvVar(adapterId: string): string {
  return Array.from(adapterId.toLowerCase(), (ch) =>
    /^[a-z0-9]$/.test(ch)
      ? ch.toUpperCase()
      : `_${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(2, "0")}_`,
  ).join("");
}

export function getDangerousArgsEnvVar(adapterId: string): string {
  return `REX_AGENTS_DANGEROUS_ARGS_${encodeAdapterIdForEnvVar(adapterId)}`;
}

export function getRemoteBinaryEnvVar(adapterId: string): string {
  return `REX_AGENTS_REMOTE_BIN_${encodeAdapterIdForEnvVar(adapterId)}`;
}

/**
 * Parse a CLI-flag override string into argv tokens without invoking a shell.
 * Supports either a JSON array of strings (e.g. `["--permission-mode","bypassPermissions"]`)
 * or whitespace/quote-delimited flags (e.g. `--permission-mode bypassPermissions`).
 */
export function parseArgOverrideString(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return [...parsed];
      }
    } catch {
      // Fall through to token parsing.
    }
  }
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[++i]!;
      hasToken = true;
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function readUserConfigDangerousArgs(
  adapterId: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] | null {
  const configPath = getUserConfigPath(env);
  if (!existsSync(configPath)) return null;
  try {
    const st = statSync(configPath);
    if ((st.mode & 0o022) !== 0) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      dangerousArgs?: Record<string, unknown>;
    };
    const entry = parsed?.dangerousArgs?.[adapterId];
    if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
      return [...entry];
    }
    if (typeof entry === "string") {
      return parseArgOverrideString(entry);
    }
  } catch {
    // Ignore unreadable or malformed user config.
  }
  return null;
}

/**
 * Resolve effective dangerous-mode CLI flags for a harness so users can override flags
 * immediately via env var (`REX_AGENTS_DANGEROUS_ARGS_<ID>`) or `~/.config/rex-agents/config.json`
 * if an upstream CLI renames or changes its autonomous-mode flags in the future.
 */
export function resolveDangerousModeFlags(opts: {
  adapterId: string;
  defaultFlags: readonly string[] | (() => readonly string[]);
  env?: NodeJS.ProcessEnv;
}): {
  flags: string[];
  source: "env_override" | "user_config" | "default";
  envOverrideVar: string;
} {
  const env = opts.env ?? process.env;
  const envOverrideVar = getDangerousArgsEnvVar(opts.adapterId);
  const envVal = env[envOverrideVar];
  if (envVal !== undefined && envVal.trim().length > 0) {
    return {
      flags: parseArgOverrideString(envVal),
      source: "env_override",
      envOverrideVar,
    };
  }
  const userArgs = readUserConfigDangerousArgs(opts.adapterId, env);
  if (userArgs !== null) {
    return {
      flags: userArgs,
      source: "user_config",
      envOverrideVar,
    };
  }
  return {
    flags: [...(typeof opts.defaultFlags === "function" ? opts.defaultFlags() : opts.defaultFlags)],
    source: "default",
    envOverrideVar: opts.adapterId ? envOverrideVar : envOverrideVar,
  };
}

const PEER_ENVELOPE_HEADER_LINE_RE =
  /^(?:\/[a-z0-9_-]+\s+)?\[REX-AGENTS PEER REQUEST \| request_id=([^\]\s]+)\]/i;
const BARE_REQUEST_ID_LINE_RE = /^request_id=([^\s]+)/;
const LEADING_TURN_WRAPPER_RE = /^(?:<(?:pasted_content|user_request)(?:\s+[^>\r\n]*)?>\s*)+/i;

/**
 * Match a peer request turn by its opening envelope header (or opening `request_id=<id>` line)
 * so mentioning another request's ID inside a follow-up question never hijacks the earlier request.
 * Unwraps leading `<pasted_content ...>` (Claude Code) and `<USER_REQUEST>` (Antigravity CLI) tags
 * plus an optional leading slash-mode prefix (e.g. `/plan `) while remaining strictly anchored at
 * the start of the turn.
 */
export function matchesPeerRequestTurn(text: string, requestId: string): boolean {
  const normalized = text.trimStart().replace(LEADING_TURN_WRAPPER_RE, "").trimStart();
  const firstLine = normalized.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const envMatch = firstLine.match(PEER_ENVELOPE_HEADER_LINE_RE);
  if (envMatch) return envMatch[1] === requestId;
  const bareMatch = firstLine.match(BARE_REQUEST_ID_LINE_RE);
  if (bareMatch) return bareMatch[1] === requestId;
  return false;
}

/** Pi scrolls by replacing the center of its full-width top rule. */
export function piEditorFrame(lines: string[]) {
  const solid = /^─{5,}$/;
  const down = /^─+ ↓ \d+ more ─+$/;
  const bottom = lines.map((line) => solid.test(line) || down.test(line)).lastIndexOf(true);
  for (let top = bottom - 2; top >= 0; top--) {
    const rule = lines[top]!;
    if (rule.length !== lines[bottom]!.length) continue;
    const piScroll = /^─+ ↑ \d+ more ─+$/.test(rule) ? rule : undefined;
    if (piScroll || solid.test(rule)) return { top, bottom, piScroll, hiddenBelow: down.test(lines[bottom]!) };
  }
  return undefined;
}

/** Exclude completed peer questions above the current editor from dialog detection. */
/**
 * Claude Code's input box when it holds more rows than it shows: its top rule says how many stand above
 * ("─── ↑ 5 more ───") and the prompt's own row is out of sight. Only the box at the foot of the screen
 * counts, found from its bottom rule upwards, so such a rule quoted further up in the output is not one.
 */
export function claudeScrollFrame(lines: readonly string[]): { top: number; bottom: number; rule: string } | undefined {
  const bottom = lines.map((line) => /^─{5,}$/.test(line)).lastIndexOf(true);
  if (bottom <= 0 || lines.slice(bottom + 1).some((line) => /^❯/.test(line))) return undefined;
  const wide = [...lines[bottom]!].length;
  for (let top = bottom - 1; top >= 0; top--) {
    const rule = lines[top]!;
    // The box's own plain top rule: nothing stands above it.
    if (rule === lines[bottom]) return undefined;
    if (/^─+ ↑ \d+ more ─+$/.test(rule) && [...rule].length === wide) return { top, bottom, rule };
  }
  return undefined;
}

export function screenTail(screen: string, limit: number, frameTop?: number): string {
  const lines = screen.split(/\r?\n/);
  const rules = lines.flatMap((line, i) => /^\s*─{5,}\s*$/.test(line) ? [i] : []);
  const editorStart = frameTop ?? rules.at(-2);
  if (editorStart !== undefined) {
    for (let i = editorStart - 1; i >= 0; i--) {
      if (/^\s*--- END PEER QUESTION \| request_id=[a-f0-9]{32} ---\s*$/.test(lines[i]!)) {
        return lines.slice(Math.max(i + 1, lines.length - limit)).join("\n");
      }
    }
  }
  return lines.slice(-limit).join("\n");
}

export function checkEffort(adapter: import("./types.js").HarnessAdapter, effort?: string): void {
  if (effort === undefined) return;
  const levels = adapter.capabilities.effortLevels;
  if (!levels?.includes(effort)) {
    const reason = levels?.length ? `choose ${levels.join(", ")}` : "this harness does not expose effort selection";
    throw new Error(`Unsupported --effort for ${adapter.id}. ${reason}.`);
  }
}
