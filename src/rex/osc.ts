import { createHash } from "node:crypto";
import { sanitizeSingleLine } from "../security/redact.js";

export type ProgramState = "idle" | "working" | "blocked" | "done" | "error";

export interface Osc7501Record {
  id?: string;
  state: ProgramState | string;
  kind?: string;
  app?: string;
  effective_app?: string;
  title?: string;
  msg?: string;
  updated_at?: string;
  owner?: {
    pid?: number;
    name?: string;
  };
}

export interface EvaluatedStatusTree {
  rootState: "idle" | "done" | "working" | "blocked" | "error" | "none";
  rootOwnerPid: number | null;
  effectiveApp: string | null;
  rootMessage: string;
  rootUpdatedAt: string | null;
  isResting: boolean;
  isBlocked: boolean;
  blockedKind: string | null;
  blockedMessage: string;
  activeChildTasks: Array<{ id: string; state: string; title: string }>;
}

/**
 * Evaluate Rex's multi-record OSC 7501 `program_status` tree for a terminal pane.
 *
 * Verified live behavior across Claude Code, Codex, Antigravity, and Pi:
 * - Resting panes report `idle` on fresh startup and `done` (or `error`) after Turn 1.
 * - Background subagents/timers appear as child records carrying `id: "<task-id>"`.
 * - Any `blocked` record at root OR child depth means the pane is waiting on a user prompt.
 */
export function evaluateProgramStatusTree(
  records: readonly Osc7501Record[] | undefined | null,
  expectedOwnerPid?: number | null,
): EvaluatedStatusTree {
  if (!records || records.length === 0) {
    return {
      rootState: "none",
      rootOwnerPid: null,
      effectiveApp: null,
      rootMessage: "",
      rootUpdatedAt: null,
      isResting: false,
      isBlocked: false,
      blockedKind: null,
      blockedMessage: "",
      activeChildTasks: [],
    };
  }

  const matchingRoot =
    (expectedOwnerPid
      ? records.find((r) => !r.id && r.owner?.pid === expectedOwnerPid)
      : undefined) ??
    records.find((r) => !r.id) ??
    records[0];

  const blockedRec = records.find((r) => r.state === "blocked");
  const activeChildTasks = records
    .filter((r) => Boolean(r.id) && (r.state === "working" || r.state === "blocked"))
    .map((r) => ({
      id: sanitizeSingleLine(r.id, 48),
      state: sanitizeSingleLine(r.state, 24),
      title: sanitizeSingleLine(r.title || r.msg, 120),
    }));

  const rawState = matchingRoot?.state ?? "none";
  const normalizedRootState: EvaluatedStatusTree["rootState"] =
    rawState === "idle" ||
    rawState === "done" ||
    rawState === "working" ||
    rawState === "blocked" ||
    rawState === "error"
      ? rawState
      : "none";

  const rootOwnerPid = matchingRoot?.owner?.pid ?? null;
  const ownerMatches = !expectedOwnerPid || rootOwnerPid === expectedOwnerPid;

  return {
    rootState: normalizedRootState,
    rootOwnerPid,
    effectiveApp: matchingRoot?.effective_app || matchingRoot?.app || null,
    rootMessage: sanitizeSingleLine(matchingRoot?.msg || matchingRoot?.title, 160),
    rootUpdatedAt: typeof matchingRoot?.updated_at === "string" ? matchingRoot.updated_at : null,
    isResting:
      ownerMatches &&
      !blockedRec &&
      (normalizedRootState === "idle" || normalizedRootState === "done"),
    isBlocked: Boolean(blockedRec),
    blockedKind: blockedRec ? sanitizeSingleLine(blockedRec.kind || "unknown", 32) : null,
    blockedMessage: blockedRec ? sanitizeSingleLine(blockedRec.msg || blockedRec.title, 160) : "",
    activeChildTasks,
  };
}

function encodeSafeKey(value: string): string {
  if (!/^[a-z]+$/.test(value)) {
    throw new Error(`Invalid OSC key: ${value}`);
  }
  return value;
}

function encodeSafeTokenValue(value: string): string {
  if (!/^[A-Za-z0-9_.,+/=-]+$/.test(value)) {
    throw new Error(`Invalid OSC token value: ${value}`);
  }
  return value;
}

/**
 * Build an OSC 7501 Program Status sequence (`ESC ] 7501 ; pairs ESC \`).
 * Strips all control characters before base64-encoding `msg` and `title` per spec.
 */
export function buildOsc7501Report(opts: {
  state: ProgramState;
  app: string;
  id?: string;
  kind?: string;
  title?: string;
  msg?: string;
}): string {
  const pairs: string[] = [
    `${encodeSafeKey("state")}=${encodeSafeTokenValue(opts.state)}`,
    `${encodeSafeKey("app")}=${encodeSafeTokenValue(opts.app)}`,
  ];
  if (opts.id) {
    pairs.push(`id=${encodeSafeTokenValue(opts.id)}`);
  }
  if (opts.kind) {
    pairs.push(`kind=${encodeSafeTokenValue(opts.kind)}`);
  }
  if (opts.title) {
    const cleanTitle = sanitizeSingleLine(opts.title, 160);
    if (cleanTitle) {
      pairs.push(`title=${Buffer.from(cleanTitle, "utf8").toString("base64")}`);
    }
  }
  if (opts.msg) {
    const cleanMsg = sanitizeSingleLine(opts.msg, 200);
    if (cleanMsg) {
      pairs.push(`msg=${Buffer.from(cleanMsg, "utf8").toString("base64")}`);
    }
  }
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

export function buildOsc7501Clear(opts?: { app?: string; id?: string }): string {
  const pairs: string[] = ["clear=1"];
  if (opts?.app) pairs.push(`app=${encodeSafeTokenValue(opts.app)}`);
  if (opts?.id) pairs.push(`id=${encodeSafeTokenValue(opts.id)}`);
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f-\x9f]/.test(value);
}

/**
 * Compute the OSC 7577 plain SHA-256 MAC (`sha256(body + ":" + token)` in lowercase hex).
 */
export function computeOsc7577Mac(body: string, token: string): string {
  return createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
}

/**
 * Build an OSC 7577 Program Resume report (`ESC ] 7577 ; pid=...:time=...:argv=...:mac=... ESC \`).
 */
export function buildOsc7577Report(opts: {
  pid: number;
  argv: readonly string[];
  cwd?: string;
  timeSec?: number;
  token: string;
}): string {
  if (!opts.argv.length || !opts.argv[0]) {
    throw new Error("OSC 7577 argv must contain at least one non-empty command element");
  }
  for (const arg of opts.argv) {
    if (hasControlChars(arg)) {
      throw new Error("OSC 7577 argv element contains disallowed control characters");
    }
  }
  const timeSec = opts.timeSec ?? Math.floor(Date.now() / 1000);
  const encodedArgv = opts.argv.map((a) => Buffer.from(a, "utf8").toString("base64")).join(",");
  const parts = [`pid=${Math.trunc(opts.pid)}`, `time=${Math.trunc(timeSec)}`, `argv=${encodedArgv}`];
  if (opts.cwd) {
    if (hasControlChars(opts.cwd) || !opts.cwd.startsWith("/")) {
      throw new Error("OSC 7577 cwd must be an absolute path with no control characters");
    }
    parts.push(`cwd=${Buffer.from(opts.cwd, "utf8").toString("base64")}`);
  }
  const body = parts.join(":");
  const mac = computeOsc7577Mac(body, opts.token);
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

export function buildOsc7577Clear(opts: { pid: number; timeSec?: number; token: string }): string {
  const timeSec = opts.timeSec ?? Math.floor(Date.now() / 1000);
  const body = `pid=${Math.trunc(opts.pid)}:time=${Math.trunc(timeSec)}:clear=1`;
  const mac = computeOsc7577Mac(body, opts.token);
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}
