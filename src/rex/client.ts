import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { quotable, sanitizeSingleLine } from "../security/redact.js";
import type { Osc7501Record } from "./osc.js";

export class RexSandboxError extends Error {
  readonly code = "SANDBOX_RESTRICTED";
  constructor(message: string) {
    super(message);
    this.name = "RexSandboxError";
  }
}

export interface RexWhoami {
  account?: string;
  endpoint?: string;
  pid?: number;
  instance_id: string;
  host_id: string;
  rex_version?: string;
  api_revision?: number;
  session_id?: string;
  window_id?: string;
  block_id?: string;
}

export interface RexSessionSummary {
  session_id: string;
  label?: string;
}

export interface RexWindowSummary {
  window_id: string;
  label?: string;
  focused_block_id?: string;
}

export interface RexSessionInspect {
  session_id: string;
  label?: string;
  active_window_id?: string;
  windows?: RexWindowSummary[];
}

export interface RexBlockSummary {
  block_id: string;
  label?: string;
  creator_name?: string;
  flavor?: string;
  host_id?: string;
  placement?: string;
  window_id?: string;
  owner?: string;
}

export interface RexProcessEntry {
  pid: number;
  user_id?: number;
  user?: string;
  name?: string;
  path?: string;
  invoked_path?: string;
  script?: string;
  argv0?: string;
  cwd?: string;
}

/** Rex 1.0 sends an object, older ones a number. */
export type RexExit = number | { exit_code?: number; error?: string };

export function describeExit(exit: RexExit): string {
  if (typeof exit === "number") return `exited with status ${exit}`;
  // A program ended by a signal has no status of its own.
  return typeof exit.exit_code === "number" && exit.exit_code >= 0
    ? `exited with status ${exit.exit_code}`
    : `ended (${sanitizeSingleLine(typeof exit.error === "string" ? exit.error : "", 80) || "no status given"})`;
}

export interface RexBlockProcess {
  last_exit?: RexExit | null;
  child?: RexProcessEntry | null;
  foreground?: RexProcessEntry | null;
  ancestors?: RexProcessEntry[];
  home?: string;
}

export interface RexResumeRecord {
  owner?: { pid?: number; name?: string };
  program?: string;
  program_path?: string;
  cwd?: string;
  reported_at?: string;
  source?: string;
  chosen?: boolean;
  trusted?: boolean;
  untrusted_reason?: string;
  rule?: string;
  command?: string[];
}

export interface RexBlockModes {
  screen?: "primary" | "alternate" | string;
  modes?: Array<{ name?: string; number?: number; set?: boolean; enabled?: boolean }>;
}

export interface RexHostEntry {
  label: string;
  endpoint?: string;
  /** Every address Rex tries, in turn. */
  endpoints?: string[];
  address?: string;
  this_machine?: boolean;
  reached?: boolean;
  host_id?: string;
}

export interface RexHostsResponse {
  home?: RexHostEntry | null;
  hosts?: RexHostEntry[];
  warnings?: string[];
}

/** One readable line of a Rex error. Rex lists every address it tried, and Node repeats the whole command. */
export function shortProblem(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).slice(0, 8_000);
  const first = text.split("\n").map((row) => row.replace(/^(?:Error|Command failed):\s*/, "").trim())
    .find((row) => row && !/--server |^probing /.test(row)) ?? "";
  // Another machine may have written it, so it stays in quotes.
  return `Rex says "${quotable(first.split(": ").slice(-2).join(": "), 140) || "nothing"}"`;
}

/** Rex 1.0 wraps each host as { host: { label, endpoints, ... }, from, held }. Older builds listed the fields directly. */
export function readHostEntry(entry: unknown): RexHostEntry[] {
  if (!entry || typeof entry !== "object") return [];
  const outer = entry as Record<string, unknown>;
  const host = (outer.host && typeof outer.host === "object" ? outer.host : outer) as Record<string, unknown>;
  const label = typeof host.label === "string" ? host.label.trim() : "";
  if (!label) return [];
  const endpoints = Array.isArray(host.endpoints) ? host.endpoints.filter((e): e is string => typeof e === "string") : [];
  const endpoint = typeof host.endpoint === "string" ? host.endpoint : endpoints[0];
  return [{
    label,
    ...(endpoint ? { endpoint } : {}),
    ...(endpoints.length ? { endpoints } : {}),
    ...(typeof host.address === "string" ? { address: host.address } : {}),
    ...(typeof host.host_id === "string" && host.host_id ? { host_id: host.host_id } : {}),
    ...(host.this_machine === true || outer.this_machine === true ? { this_machine: true } : {}),
    ...(typeof outer.reached === "boolean" ? { reached: outer.reached } : typeof host.reached === "boolean" ? { reached: host.reached } : {}),
  }];
}

/** Every address Rex tries for a host, in turn. */
export function addressesOf(host: RexHostEntry): string[] {
  return host.endpoints ?? [host.endpoint ?? host.address ?? ""].filter(Boolean);
}

/**
 * An earlier entry of Rex's list that leads to the same machine: Rex saved the same machine ID for both, or tries the
 * same address first and one of the two has no other way than the other has. Only this machine's own list decides that.
 * What a machine says its ID is doesn't.
 */
export function sameMachineAs(host: RexHostEntry, earlier: readonly RexHostEntry[]): RexHostEntry | undefined {
  const mine = addressesOf(host);
  return earlier.find((other) => {
    if (host.host_id && other.host_id) return host.host_id === other.host_id;
    const theirs = addressesOf(other);
    return mine.length > 0 && mine[0] === theirs[0] && (mine.every((address) => theirs.includes(address)) || theirs.every((address) => mine.includes(address)));
  });
}

/** Whether a host that surely is the same machine as one that didn't answer has another way to it. */
export function hasOtherWay(host: RexHostEntry, failed: RexHostEntry): boolean {
  return addressesOf(host).some((address) => !addressesOf(failed).includes(address));
}

export interface NewPaneResult {
  window_id?: string;
  block_ids: string[];
}

export interface PaneDelivery {
  sessionId: string;
  confirmPaste: () => Promise<void>;
}

export interface SessionDiscovery {
  view: RexSessionInspect;
  blocks: RexBlockSummary[];
  terminals: Map<string, {
    process: RexBlockProcess;
    status: Osc7501Record[];
    resume: RexResumeRecord[];
    title: string;
  }>;
}

// One connection per session. Keep all selectors in stdin JSON and all method
// names fixed. Never reuse discovery data as authorization to type or close.
const DISCOVER_SESSION = `
local s = rex.args.session_id
local view = rex.call("session.view", {session_id=s})
local blocks = rex.call("session.list_blocks", {session_id=s}).blocks
local function read(b, method)
  return rex.call("block.method", {session_id=s, block_id=b, method=method})
end
local panes = {}
for _, b in ipairs(blocks) do
  if b.creator_name == "com.superlogical.terminal" then
    local id = b.block_id
    panes[id] = {
      process=read(id, "process"), status=read(id, "program_status").records,
      resume=read(id, "program_resume_records").records, title=read(id, "title").title
    }
  end
end
return {session_id=s, windows=view.windows, active_window_id=view.active_window_id, blocks=blocks, panes=panes}
`;

export interface StatusWatch {
  wait(maxMs: number): Promise<void>;
  close(): void;
}

export interface RexClient {
  watchStatus?(sessionId: string, blockId: string): StatusWatch;
  discoverSession?(sessionId: string): SessionDiscovery | undefined;
  readonly binaryPath: string;
  readonly server?: string;
  listHosts?(): RexHostsResponse;
  forServer?(server?: string): RexClient;
  whoami(): RexWhoami;
  listSessions(): RexSessionSummary[];
  listWindows(sessionId: string): RexWindowSummary[];
  inspectSession(sessionId: string): RexSessionInspect;
  listBlocks(sessionId: string): RexBlockSummary[];
  getBlockProcess(blockId: string): RexBlockProcess;
  getBlockProgramStatus(blockId: string): Osc7501Record[];
  getBlockResumeRecords(blockId: string): RexResumeRecord[];
  /** One key press in a pane. Only for a pane this tool opened itself. */
  sendKey?(sessionId: string, blockId: string, key: "up" | "down" | "enter"): void;
  getBlockTitle(blockId: string): string;
  getBlockModes(blockId: string): RexBlockModes;
  captureBlock(blockId: string, opts?: { trim?: boolean; maxChars?: number }): string;
  /** The end of the screen as the terminal drew it, with what makes letters bold, faint or coloured. */
  captureBlockStyled?(blockId: string): string;
  submitText(blockId: string, text: string, delivery: PaneDelivery): void | Promise<void>;
  openWindow(opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    label?: string;
    focus?: boolean;
    keepOpen?: boolean;
    command?: readonly string[];
  }): NewPaneResult;
  openSplit(opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    ratio?: number;
    cwd: string;
    label?: string;
    focus?: boolean;
    keepOpen?: boolean;
    command?: readonly string[];
  }): NewPaneResult;
  closeBlock(blockId: string): void;
  closeWindow(windowId: string): void;
}

export function isRexClientSameAsLocal(rex: RexClient, who?: RexWhoami): boolean {
  if (!rex.server) return true;
  const resolvedWho = who ?? rex.whoami();
  if (rex.forServer) {
    try {
      const localProbe = rex.forServer(undefined);
      // This machine's own answer decides. The other side could claim a pane of the caller's.
      if (localProbe !== rex && !localProbe.server) return localProbe.whoami().instance_id === resolvedWho.instance_id;
    } catch {
      return false;
    }
  }
  return Boolean(resolvedWho.block_id);
}

function extractRexErrorDetail(err: unknown): string {
  if (err && typeof err === "object") {
    const stderrVal = (err as { stderr?: unknown }).stderr;
    if (typeof stderrVal === "string" && stderrVal.trim().length > 0) {
      return stderrVal.trim();
    }
    if (Buffer.isBuffer(stderrVal)) {
      const text = stderrVal.toString("utf8").trim();
      if (text.length > 0) return text;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const stripped = msg.replace(/^Command failed:[^\n]*\n?/, "").trim();
  return stripped || msg;
}

export function isConfirmedBlockMissingError(err: unknown): boolean {
  const detail = extractRexErrorDetail(err);
  if (
    /\b(host|server|socket|connection|network|dns|timeout|timed out|refused|unreachable|econnreset|econnrefused|epipe|reset)\b/i.test(
      detail,
    )
  ) {
    return false;
  }
  return /\b(block\b[^\n]*\b(not found|does not exist|already closed)|no such block|unknown block)\b/i.test(
    detail,
  );
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `rex` CLI reliably across interactive shells, non-login subshells,
 * macOS Rex.app bundles (note spaces in `Application Support/com.superlogical.rex/Rex Server.app`),
 * and Linux installs.
 */
export function resolveRexBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.REX_CLI_PATH?.trim();
  if (explicit && isExecutable(explicit)) return explicit;

  const rexBinDir = env.REX_BIN_DIR?.trim();
  if (rexBinDir) {
    const candidate = join(rexBinDir, "rex");
    if (isExecutable(candidate)) return candidate;
  }

  for (const dir of (env.PATH || "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "rex");
    if (isExecutable(candidate)) return candidate;
  }

  const home = homedir();
  const fallbacks = [
    join(
      home,
      "Library",
      "Application Support",
      "com.superlogical.rex",
      "RexServer",
      "Versions",
      "Current",
      "Rex Server.app",
      "Contents",
      "MacOS",
      "rex",
    ),
    "/Applications/Rex.app/Contents/MacOS/rex",
    join(home, ".local", "bin", "rex"),
    "/opt/homebrew/bin/rex",
    "/usr/local/bin/rex",
    "/usr/bin/rex",
  ];
  for (const candidate of fallbacks) {
    if (existsSync(candidate) && isExecutable(candidate)) return candidate;
  }
  throw new Error(
    "Unable to find the `rex` CLI binary. Install Rex or set REX_CLI_PATH / REX_BIN_DIR.",
  );
}

export class CliRexClient implements RexClient {
  readonly binaryPath: string;
  readonly server?: string;
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  constructor(opts?: { binaryPath?: string; server?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) {
    this.binaryPath = opts?.binaryPath ?? resolveRexBinary(opts?.env);
    const trimmedServer = opts?.server?.trim();
    this.server = trimmedServer && trimmedServer.toLowerCase() !== "local" ? trimmedServer : undefined;
    this.timeoutMs = opts?.timeoutMs ?? 10_000;
    this.env = opts?.env;
  }

  forServer(server?: string): CliRexClient {
    return new CliRexClient({
      binaryPath: this.binaryPath,
      server,
      timeoutMs: this.timeoutMs,
      env: this.env,
    });
  }

  private runRaw(args: readonly string[], input?: string, opts?: { omitServerFlag?: boolean }): string {
    const finalArgs =
      this.server && !opts?.omitServerFlag ? ["--server", this.server, ...args] : [...args];
    try {
      if (input !== undefined) {
        const res = spawnSync(this.binaryPath, finalArgs, {
          input,
          encoding: "utf8",
          timeout: this.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          ...(this.env ? { env: this.env } : {}),
        });
        if (res.error) throw res.error;
        if (res.status !== 0) {
          const stderr = (res.stderr || "").trim();
          this.checkSandboxError(stderr);
          throw new Error(`rex ${args[0] ?? ""} failed (exit ${res.status}): ${stderr}`);
        }
        return res.stdout || "";
      }

      return execFileSync(this.binaryPath, finalArgs, {
        encoding: "utf8",
        timeout: this.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        ...(this.env ? { env: this.env } : {}),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const stderr =
        typeof (err as { stderr?: unknown })?.stderr === "string"
          ? ((err as { stderr: string }).stderr ?? "")
          : Buffer.isBuffer((err as { stderr?: unknown })?.stderr)
            ? (err as { stderr: Buffer }).stderr.toString("utf8")
            : "";
      this.checkSandboxError(`${msg}\n${stderr}`);
      throw err;
    }
  }

  private checkSandboxError(detail: string): void {
    if (/operation not permitted|permission denied|EPERM|EACCES|server\.sock/i.test(detail)) {
      throw new RexSandboxError(
        `Command sandbox blocked access to the local Rex server socket (${detail.trim()}). ` +
          `Re-run this rex-agents command outside the terminal sandbox or grant Unix socket access.`,
      );
    }
  }

  private runJson<T>(args: readonly string[], opts?: { omitServerFlag?: boolean }): T {
    const out = this.runRaw(args, undefined, opts).trim();
    return JSON.parse(out) as T;
  }

  listHosts(): RexHostsResponse {
    const answer = this.runJson<Omit<RexHostsResponse, "hosts"> & { hosts?: unknown[] }>(["hosts", "--json"], { omitServerFlag: true });
    return { ...answer, hosts: (Array.isArray(answer.hosts) ? answer.hosts : []).flatMap(readHostEntry) };
  }

  whoami(): RexWhoami {
    return this.runJson<RexWhoami>(["whoami", "--json"]);
  }

  listSessions(): RexSessionSummary[] {
    const res = this.runJson<{ sessions?: RexSessionSummary[] }>(["ls", "--json"]);
    return res.sessions ?? [];
  }

  listWindows(sessionId: string): RexWindowSummary[] {
    const res = this.runJson<{ windows?: RexWindowSummary[] }>([
      "window",
      "ls",
      "-s",
      sessionId,
      "--json",
    ]);
    return res.windows ?? [];
  }

  inspectSession(sessionId: string): RexSessionInspect {
    return this.runJson<RexSessionInspect>(["session", "inspect", sessionId, "--json"]);
  }

  listBlocks(sessionId: string): RexBlockSummary[] {
    const res = this.runJson<{ blocks?: RexBlockSummary[] }>([
      "block",
      "ls",
      "-s",
      sessionId,
      "--json",
    ]);
    return res.blocks ?? [];
  }

  watchStatus(sessionId: string, blockId: string): StatusWatch {
    const args = ["events", "--session", sessionId, "--json"];
    if (this.server) args.unshift("--server", this.server);
    const stream = spawn(this.binaryPath, args, { env: this.env, stdio: ["ignore", "pipe", "ignore"] });
    let pending = false;
    let wake: (() => void) | undefined;
    let buffer = "";
    let stopped = false;
    const changed = () => {
      if (wake) wake();
      else pending = true;
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      changed();
    };
    stream.on("error", stop);
    stream.on("close", stop);
    stream.stdout.setEncoding("utf8");
    stream.stdout.on("data", (data: string) => {
      buffer += data;
      if (buffer.length > 1024 * 1024) {
        buffer = "";
        stream.kill();
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        try {
          const message = JSON.parse(line);
          const event = message?.payload?.event;
          if (message?.type === "session_event" && message.payload.session_id === sessionId &&
              event?.type === "block_event" && event.payload?.block_id === blockId &&
              event.payload.name === "program_status_changed") changed();
        } catch {
          // Events only accelerate polling. Never trust them as reply evidence.
        }
      }
    });
    return {
      wait(maxMs) {
        if (pending) {
          pending = false;
          return Promise.resolve();
        }
        return new Promise<void>(resolve => {
          const timer = setTimeout(() => wake?.(), stopped ? Math.min(maxMs, 450) : maxMs);
          wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
      },
      close() {
        if (!stopped) stream.kill();
        stop();
      },
    };
  }

  discoverSession(sessionId: string): SessionDiscovery | undefined {
    try {
      // Lua serializes empty tables as {} even for array fields.
      // Rex refuses to read a session the call isn't attached to, so without -s only the default one was read at once.
      const raw = this.runRaw(["do", "-s", sessionId, "-e", DISCOVER_SESSION, "--args", "-", "--json"],
        JSON.stringify({ session_id: sessionId }));
      const result = JSON.parse(raw, (key, value) => {
        if (["windows", "blocks", "status", "resume", "ancestors", "command"].includes(key) &&
            value && typeof value === "object" && !Object.keys(value).length) return [];
        return value;
      });
      if (result?.session_id !== sessionId || !Array.isArray(result.windows) ||
          !Array.isArray(result.blocks) || !result.panes) return undefined;
      const terminals: SessionDiscovery["terminals"] = new Map();
      for (const block of result.blocks) {
        const pane = result.panes[block.block_id];
        if (pane?.process && Array.isArray(pane.status) && Array.isArray(pane.resume) &&
            typeof pane.title === "string") terminals.set(block.block_id, pane);
      }
      return { view: result, blocks: result.blocks, terminals };
    } catch (err) {
      if (err instanceof RexSandboxError) throw err;
      // Older Rex, a moving block, or a reply too large for one call.
      return undefined;
    }
  }

  getBlockProcess(blockId: string): RexBlockProcess {
    return this.runJson<RexBlockProcess>(["block", "call", "-b", blockId, "process"]);
  }

  getBlockProgramStatus(blockId: string): Osc7501Record[] {
    const res = this.runJson<{ records?: Osc7501Record[] }>([
      "block",
      "call",
      "-b",
      blockId,
      "program_status",
    ]);
    return res.records ?? [];
  }

  getBlockResumeRecords(blockId: string): RexResumeRecord[] {
    const res = this.runJson<{ records?: RexResumeRecord[] }>([
      "block",
      "call",
      "-b",
      blockId,
      "program_resume_records",
    ]);
    return res.records ?? [];
  }

  sendKey(sessionId: string, blockId: string, key: "up" | "down" | "enter"): void {
    this.runRaw(["send-key", "-s", sessionId, "-b", blockId, key]);
  }

  getBlockTitle(blockId: string): string {
    const res = this.runJson<{ title?: string }>(["block", "call", "-b", blockId, "title"]);
    return res.title ?? "";
  }

  getBlockModes(blockId: string): RexBlockModes {
    return this.runJson<RexBlockModes>(["block", "call", "-b", blockId, "modes"]);
  }

  captureBlock(blockId: string, opts?: { trim?: boolean; maxChars?: number }): string {
    const args = ["capture", "-b", blockId];
    if (opts?.trim !== false) args.push("--trim");
    const out = this.runRaw(args);
    const cap = opts?.maxChars ?? 65_536;
    return out.length > cap ? out.slice(-cap) : out;
  }

  captureBlockStyled(blockId: string): string {
    return this.runRaw(["capture", "-b", blockId, "--trim", "--format", "vt"]).slice(-16_000);
  }

  /** Probe the selected server and CLI without sending input to any pane. */
  checkDeliverySupport(): void {
    const method = this.runJson<{ name?: string; input_schema?: unknown }>([
      "api", "describe", "block.event", "--json",
    ]);
    if (method.name !== "block.event" || !/\bpaste\b/i.test(JSON.stringify(method))) {
      throw new Error("Rex does not advertise block.event paste support");
    }
    if (!/stdin|standard input/i.test(this.runRaw(["api", "call", "--help"]))) {
      throw new Error("rex api call lacks JSON input over stdin");
    }
    const keys = this.runRaw(["send-key", "--help"]);
    if (!keys.includes("--block") || !keys.includes("--session")) {
      throw new Error("rex send-key lacks block or session targeting");
    }
  }

  // The paste acknowledgement means queued, not rendered. Never retry either
  // operation automatically, even on timeout. Only the JSON stdin carries text.
  async submitText(blockId: string, text: string, delivery: PaneDelivery): Promise<void> {
    const { sessionId, confirmPaste } = delivery;
    this.runRaw(["api", "call", "block.event", "-"], JSON.stringify({
      session_id: sessionId,
      block_id: blockId,
      event: { type: "paste", payload: { text } },
    }));
    let attemptedEnter = false;
    try {
      await confirmPaste();
      attemptedEnter = true;
      this.runRaw(["send-key", "-s", sessionId, "-b", blockId, "enter"]);
    } catch (err) {
      const reason = attemptedEnter ? "Enter failed" : "Enter withheld";
      throw new Error(
        `Paste succeeded in ${blockId} but ${reason}. A draft may remain. Inspect the pane before retrying. ` +
          extractRexErrorDetail(err),
      );
    }
  }

  openWindow(opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    label?: string;
    focus?: boolean;
    keepOpen?: boolean;
    command?: readonly string[];
  }): NewPaneResult {
    const args: string[] = ["window", "new", opts.name];
    if (opts.sessionId) args.push("-s", opts.sessionId);
    args.push("-c", opts.cwd);
    args.push(`--focus=${opts.focus ? "true" : "false"}`);
    if (opts.keepOpen) args.push("--keep-open");
    if (opts.command && opts.command.length > 0) {
      args.push("--shell=none");
    }
    args.push("--json");
    if (opts.command && opts.command.length > 0) {
      args.push("--", ...opts.command);
    }
    const created = this.runJson<NewPaneResult>(args);
    return created;
  }

  openSplit(opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    ratio?: number;
    cwd: string;
    label?: string;
    focus?: boolean;
    keepOpen?: boolean;
    command?: readonly string[];
  }): NewPaneResult {
    const args: string[] = [
      "split",
      "-b",
      opts.anchorBlockId,
      `--split=${opts.direction}`,
      "-c",
      opts.cwd,
      `--focus=${opts.focus ? "true" : "false"}`,
    ];
    if (opts.ratio !== undefined) args.push("--ratio", String(opts.ratio));
    if (opts.label) args.push("--label", opts.label);
    if (opts.keepOpen) args.push("--keep-open");
    if (opts.command && opts.command.length > 0) {
      args.push("--shell=none");
    }
    args.push("--json");
    if (opts.command && opts.command.length > 0) {
      args.push("--", ...opts.command);
    }
    return this.runJson<NewPaneResult>(args);
  }

  closeBlock(blockId: string): void {
    this.runRaw(["block", "close", blockId]);
  }

  closeWindow(windowId: string): void {
    this.runRaw(["window", "close", windowId]);
  }
}
