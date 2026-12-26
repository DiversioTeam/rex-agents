import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import type { ResolvedBinary } from "../adapters/types.js";

/** How much of one plan window is left. */
export interface PlanUsage {
  agent: string;
  window: string;
  percentLeft: number;
  resetsAt: string | null;
}

export interface SignIn {
  name: string;
  /** Plan or kind of login, never a name, address or token. */
  detail?: string;
  /** The same mark on two machines means the same login. It only holds for one look around: see `accountMark`. */
  account?: string;
}

const ASK_MS = 8_000;
const ENDINGS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/**
 * Tells two logins apart without saying whose they are. The salt is new for every look around, so a mark can't be
 * collected, compared later or looked up in a list of known addresses made before.
 */
export function accountMark(salt: string, kind: string, id: unknown): string | undefined {
  if (!salt || typeof id !== "string" || !id.trim()) return undefined;
  return createHash("sha256").update(`${salt}:${kind}:${id.trim().toLowerCase()}`).digest("hex").slice(0, 16);
}

function runJson(binary: ResolvedBinary, args: readonly string[], env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((done) => {
    execFile(binary.executable, [...binary.prefixArgs, ...args], { env, encoding: "utf8", timeout: ASK_MS, maxBuffer: 1024 * 1024 }, (_err, stdout) => {
      try {
        done(JSON.parse(stdout));
      } catch {
        done(null);
      }
    }).stdin?.end();
  });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function windowName(minutes: unknown): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "current";
  if (minutes < 60) return `${Math.round(minutes)} minutes`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} hours`;
  const days = Math.round(minutes / 1440);
  return days === 7 ? "weekly" : days >= 28 && days <= 31 ? "monthly" : `${days} days`;
}

/** Seconds since 1970 as a date, or null for anything that isn't one near now. */
function when(seconds: unknown): string | null {
  return typeof seconds === "number" && seconds > 1e9 && seconds < 1e10 ? new Date(seconds * 1000).toISOString() : null;
}

function percentLeft(used: unknown): number | null {
  return typeof used === "number" && Number.isFinite(used) ? Math.round(Math.min(100, Math.max(0, 100 - used))) : null;
}

/** Codex answers about its own login and limits over its app server, without a model request. */
export function askCodex(binary: ResolvedBinary, salt: string, env: NodeJS.ProcessEnv): Promise<{ signIn?: SignIn; usage: PlanUsage[] }> {
  return new Promise((done) => {
    const answers = new Map<number, Record<string, unknown>>();
    let text = "";
    let over = false;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      for (const signal of ENDINGS) process.off(signal, ended);
      try {
        // `codex` can be a launcher, so the whole group goes. Windows has no groups.
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill();
      } catch {
        // Already gone.
      }
      const account = record(answers.get(3)?.account);
      const workspace = record(answers.get(3)?.workspaceRouting).chatgptAccountId;
      const limits = record(answers.get(2)?.rateLimits);
      const usage: PlanUsage[] = [];
      for (const key of ["primary", "secondary"]) {
        const window = record(limits[key]);
        const left = percentLeft(window.usedPercent);
        if (left === null) continue;
        usage.push({
          agent: "codex",
          window: windowName(window.windowDurationMins),
          percentLeft: left,
          resetsAt: when(window.resetsAt),
        });
      }
      const plan = account.planType ?? limits.planType;
      const signedIn = Object.keys(account).length > 0 || usage.length > 0;
      done({
        usage,
        ...(signedIn
          ? { signIn: { name: "codex", ...(typeof plan === "string" ? { detail: plan } : {}), ...mark(salt, "codex", both(workspace, account.email)) } }
          : {}),
      });
    };
    const limit = setTimeout(finish, ASK_MS);
    // It runs in a group of its own, so it wouldn't end together with this process. This is in place before
    // it is started: a signal that came in the moment between the two ended this process and left it running.
    const ended = (signal: NodeJS.Signals) => {
      finish();
      process.kill(process.pid, signal);
    };
    for (const signal of ENDINGS) process.once(signal, ended);
    const child = spawn(binary.executable, [...binary.prefixArgs, "app-server"], { env, stdio: ["pipe", "pipe", "ignore"], detached: true });
    child.on("error", finish);
    child.on("exit", finish);
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const message = record(JSON.parse(line));
          if (typeof message.id === "number") answers.set(message.id, record(message.result));
          // It takes questions only after it has answered the first one.
          if (message.id === 1) send(questions);
        } catch {
          // Not a message.
        }
      }
      if (answers.has(2) && answers.has(3)) finish();
    });
    const questions = [
      { method: "initialized" },
      { id: 2, method: "account/rateLimits/read" },
      { id: 3, method: "account/read", params: {} },
    ];
    const send = (messages: readonly object[]) => child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
    send([{ id: 1, method: "initialize", params: { clientInfo: { name: "rex-agents", version: "1" } } }]);
  });
}

/** One person can have a plan of their own and one at work under the same address. Without both parts nothing is compared. */
function both(organization: unknown, person: unknown): string | undefined {
  return typeof organization === "string" && organization && typeof person === "string" && person ? `${organization}:${person}` : undefined;
}

function mark(salt: string, kind: string, id: unknown): { account?: string } {
  const account = accountMark(salt, kind, id);
  return account ? { account } : {};
}

/** Claude Code tells who is signed in. It has no command for what is left of a plan. */
export async function askClaude(binary: ResolvedBinary, salt: string, env: NodeJS.ProcessEnv): Promise<SignIn | undefined> {
  const status = record(await runJson(binary, ["auth", "status", "--json"], env));
  if (status.loggedIn !== true) return undefined;
  const plan = status.subscriptionType;
  return { name: "claude", ...(typeof plan === "string" ? { detail: plan } : {}), ...mark(salt, "claude", both(status.orgId, status.email)) };
}

/** "Five Hour Limit Remaining" and the like. */
export function planWindow(text: string): string {
  const numbers: Record<string, number> = { one: 1, two: 2, three: 3, five: 5, twelve: 12 };
  const counted = /\b(\d{1,3}|one|two|three|five|twelve)[\s-]*(min|hour|hr|day)/i.exec(text);
  if (counted) return `${numbers[counted[1]!.toLowerCase()] ?? Number(counted[1])} ${{ min: "minutes", hour: "hours", hr: "hours", day: "days" }[counted[2]!.toLowerCase()]}`;
  return /week/i.test(text) ? "weekly" : /month/i.test(text) ? "monthly" : /da(?:y|ily)/i.test(text) ? "daily" : "current";
}

/** Antigravity prints its limits as tab separated lines: group, window, percent left, reset time. */
export async function askAgy(binary: ResolvedBinary, env: NodeJS.ProcessEnv): Promise<{ signIn?: SignIn; usage: PlanUsage[] }> {
  const text = record(await runJson(binary, ["usage", "--json"], env)).response;
  const usage: PlanUsage[] = [];
  for (const line of typeof text === "string" ? text.split("\n") : []) {
    const [group, window, left, resets] = line.split("\t");
    const percent = /^(\d+(?:\.\d+)?)%?$/.exec(left?.trim() ?? "");
    if (!group || !window || !percent) continue;
    const at = resets ? Date.parse(resets.trim()) : NaN;
    usage.push({
      agent: `agy ${group.replace(/ models$/i, "").trim()}`,
      window: planWindow(window),
      percentLeft: Math.min(100, Math.round(Number(percent[1]))),
      resetsAt: Number.isNaN(at) ? null : new Date(at).toISOString(),
    });
  }
  return { usage, ...(usage.length ? { signIn: { name: "agy" } } : {}) };
}
