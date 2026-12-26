import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function getStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.REX_AGENTS_STATE_DIR?.trim();
  if (override) return ensurePrivateDir(override);
  const xdg = env.XDG_STATE_HOME?.trim();
  const base = xdg ? xdg : join(homedir(), ".local", "state");
  return ensurePrivateDir(join(base, "rex-agents"));
}

export function ensurePrivateDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod.
  }
  return dirPath;
}

export function writePrivateJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function getProcessStartSignature(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    }).trim();
  } catch {
    return "alive";
  }
}

export function isProcessInstanceAlive(pid: number, expectedStartSig?: string | null): boolean {
  const current = getProcessStartSignature(pid);
  if (!current) return false;
  if (!expectedStartSig || expectedStartSig === "alive" || current === "alive") return true;
  return current === expectedStartSig;
}

/**
 * Acquire an exclusive atomic lockfile (`O_CREAT | O_EXCL`) with automatic stale-PID eviction.
 */
export async function withFileMutex<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  const payload = JSON.stringify({
    pid: process.pid,
    startSig: getProcessStartSignature(process.pid),
    acquiredAt: new Date().toISOString(),
  });

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, payload, "utf8");
      closeSync(fd);
      break;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code !== "EEXIST") throw err;

      // Evict lock if owning process died.
      const holder = readJsonIfExists<{ pid?: number; startSig?: string | null }>(lockPath);
      if (holder?.pid && !isProcessInstanceAlive(holder.pid, holder.startSig)) {
        try {
          unlinkSync(lockPath);
          continue;
        } catch {
          // Another contender won eviction.
        }
      } else {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 60_000 && !holder?.pid) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Lock vanished.
        }
      }

      if (Date.now() - start >= timeoutMs) {
        throw new Error(`Timed out acquiring state mutex ${lockPath} after ${timeoutMs}ms`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Already cleaned up.
    }
  }
}

// ============================================================================
// 1. Self-Registration Store (`registry/<safe_host>__<safe_block>.json`)
// ============================================================================

export interface PaneSessionRegistration {
  hostId?: string;
  blockId: string;
  pid: number;
  processStartSig: string | null;
  harness: string;
  sessionId: string;
  transcriptPath?: string;
  cwd: string;
  updatedAt: string;
}

function safeFileKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.-]/g, "_");
}

export function registerPaneSession(
  reg: Omit<PaneSessionRegistration, "processStartSig" | "updatedAt"> & {
    processStartSig?: string | null;
  },
  env?: NodeJS.ProcessEnv,
): void {
  const dir = ensurePrivateDir(join(getStateRoot(env), "registry"));
  const filePath = join(dir, `${safeFileKey(reg.blockId)}.json`);
  const record: PaneSessionRegistration = {
    ...reg,
    processStartSig: reg.processStartSig ?? getProcessStartSignature(reg.pid),
    updatedAt: new Date().toISOString(),
  };
  writePrivateJson(filePath, record);
}

export function readPaneRegistration(
  blockId: string,
  expectedPid?: number,
  env?: NodeJS.ProcessEnv,
): PaneSessionRegistration | null {
  const filePath = join(getStateRoot(env), "registry", `${safeFileKey(blockId)}.json`);
  const rec = readJsonIfExists<PaneSessionRegistration>(filePath);
  if (!rec) return null;
  if (!isProcessInstanceAlive(rec.pid, rec.processStartSig)) {
    return null;
  }
  if (expectedPid && rec.pid !== expectedPid) {
    return null;
  }
  return rec;
}

// ============================================================================
// 2. Atomic Wait-For Graph & Deadlock Cycle Detector (`wait-graph.json`)
// ============================================================================

export interface WaitGraphEdge {
  requestId: string;
  callerNode: string;
  targetBlockId: string;
  waiterPid: number;
  waiterStartSig: string | null;
  state: "queued" | "delivering" | "waiting_reply";
  createdAt: string;
}

interface WaitGraphFile {
  edges: WaitGraphEdge[];
}

export class DeadlockCycleError extends Error {
  readonly code = "DEADLOCK_CYCLE";
  readonly cyclePath: string[];
  constructor(cyclePath: string[]) {
    super(`Refusing peer request that would create a wait cycle: ${cyclePath.join(" -> ")}`);
    this.name = "DeadlockCycleError";
    this.cyclePath = cyclePath;
  }
}

function findCycle(edges: readonly WaitGraphEdge[], fromNode: string, toNode: string): string[] | null {
  if (fromNode === toNode) return [fromNode, toNode];
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.callerNode) ?? [];
    list.push(e.targetBlockId);
    adj.set(e.callerNode, list);
  }
  // Check if `fromNode` is reachable starting from `toNode`.
  const visited = new Set<string>();
  const stack: Array<{ node: string; path: string[] }> = [{ node: toNode, path: [fromNode, toNode] }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.node === fromNode) return cur.path;
    if (visited.has(cur.node)) continue;
    visited.add(cur.node);
    for (const next of adj.get(cur.node) ?? []) {
      stack.push({ node: next, path: [...cur.path, next] });
    }
  }
  return null;
}

export async function reserveWaitEdge(
  edge: Omit<WaitGraphEdge, "waiterPid" | "waiterStartSig" | "createdAt">,
  env?: NodeJS.ProcessEnv,
): Promise<{ queuePosition: number }> {
  const root = getStateRoot(env);
  const lockPath = join(root, "graph.lock");
  const graphPath = join(root, "wait-graph.json");

  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<WaitGraphFile>(graphPath) ?? { edges: [] };
    const liveEdges = raw.edges.filter((e) => isProcessInstanceAlive(e.waiterPid, e.waiterStartSig));

    if (edge.callerNode && !edge.callerNode.startsWith("external:")) {
      const cycle = findCycle(liveEdges, edge.callerNode, edge.targetBlockId);
      if (cycle) {
        writePrivateJson(graphPath, { edges: liveEdges });
        throw new DeadlockCycleError(cycle);
      }
    }

    const existingForTarget = liveEdges.filter((e) => e.targetBlockId === edge.targetBlockId);
    const newEdge: WaitGraphEdge = {
      ...edge,
      waiterPid: process.pid,
      waiterStartSig: getProcessStartSignature(process.pid),
      createdAt: new Date().toISOString(),
    };
    liveEdges.push(newEdge);
    writePrivateJson(graphPath, { edges: liveEdges });
    return { queuePosition: existingForTarget.length };
  });
}

export class DeliveryQueueTimeout extends Error {}

export async function waitForTargetTurnOrder(
  requestId: string,
  targetBlockId: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const root = getStateRoot(env);
  const lockPath = join(root, "graph.lock");
  const graphPath = join(root, "wait-graph.json");
  const deadline = Date.now() + timeoutMs;

  while (true) {
    // Atomic graph snapshots can tell us to keep waiting. Only the locked
    // check below can grant a turn or remove a stale predecessor.
    const first = readJsonIfExists<WaitGraphFile>(graphPath)?.edges.find(e => e.targetBlockId === targetBlockId);
    const waiting = first && first.requestId !== requestId && isProcessInstanceAlive(first.waiterPid, first.waiterStartSig);
    const isHead = !waiting && await withFileMutex(lockPath, () => {
      const raw = readJsonIfExists<WaitGraphFile>(graphPath) ?? { edges: [] };
      const liveEdges = raw.edges.filter((e) => isProcessInstanceAlive(e.waiterPid, e.waiterStartSig));
      if (liveEdges.length !== raw.edges.length) {
        writePrivateJson(graphPath, { edges: liveEdges });
      }
      const targetQueue = liveEdges.filter((e) => e.targetBlockId === targetBlockId);
      return targetQueue[0]?.requestId === requestId;
    });
    if (isHead) return;
    if (Date.now() >= deadline) {
      throw new DeliveryQueueTimeout(`Timed out waiting in delivery queue for ${targetBlockId}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function releaseWaitEdge(requestId: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const root = getStateRoot(env);
  const lockPath = join(root, "graph.lock");
  const graphPath = join(root, "wait-graph.json");

  await withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<WaitGraphFile>(graphPath) ?? { edges: [] };
    const next = raw.edges.filter(
      (e) => e.requestId !== requestId && isProcessInstanceAlive(e.waiterPid, e.waiterStartSig),
    );
    writePrivateJson(graphPath, { edges: next });
  });
}

// ============================================================================
// 3. Three-Way Lease Store (`leases.json`)
// ============================================================================

export type LeaseStatus = "creating" | "active" | "needs_human" | "released";

export interface PaneLease {
  leaseId: string;
  labelTag: string;
  status: LeaseStatus;
  hostId: string;
  serverInstanceId: string;
  sessionId: string;
  windowId?: string;
  ownsWindow?: boolean;
  blockId?: string;
  harness: string;
  cwd: string;
  spawnedPid?: number;
  spawnedStartSig?: string | null;
  sessionUuid?: string;
  ownerBlockId?: string | null;
  writeDir?: string;
  /** The named account the peer was started on, by name only. What was checked then is kept apart: `AccountBinding`. */
  account?: string;
  ephemeral: boolean;
  permissionProfile?: "read-only" | "default" | "dangerous";
  readOnlyEnforced?: boolean;
  createdAt: string;
  expiresAt: string;
}

interface LeaseStoreFile {
  leases: PaneLease[];
}

export async function createPreSpawnLease(
  init: {
    hostId: string;
    serverInstanceId: string;
    sessionId: string;
    harness: string;
    cwd: string;
    sessionUuid?: string;
    ownerBlockId?: string | null;
    writeDir?: string;
    account?: string;
    ephemeral: boolean;
    ownsWindow?: boolean;
    permissionProfile?: "read-only" | "default" | "dangerous";
    readOnlyEnforced?: boolean;
    ttlMs?: number;
  },
  env?: NodeJS.ProcessEnv,
): Promise<PaneLease> {
  const root = getStateRoot(env);
  const lockPath = join(root, "leases.lock");
  const storePath = join(root, "leases.json");
  const leaseId = randomBytes(6).toString("hex");
  const now = Date.now();
  const lease: PaneLease = {
    leaseId,
    labelTag: `rex-agents:${leaseId}`,
    status: "creating",
    hostId: init.hostId,
    serverInstanceId: init.serverInstanceId,
    sessionId: init.sessionId,
    ownsWindow: init.ownsWindow ?? false,
    harness: init.harness,
    cwd: init.cwd,
    sessionUuid: init.sessionUuid,
    writeDir: init.writeDir,
    ...(init.account ? { account: init.account } : {}),
    ownerBlockId: init.ownerBlockId ?? null,
    ephemeral: init.ephemeral,
    permissionProfile: init.permissionProfile,
    readOnlyEnforced: init.readOnlyEnforced,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (init.ttlMs ?? 4 * 60 * 60 * 1000)).toISOString(),
  };

  await withFileMutex(lockPath, () => {
    let raw = readJsonIfExists<LeaseStoreFile>(storePath);
    // A record that is there and can't be read is put aside, not written over: it may say what running peers
    // were started with.
    if (existsSync(storePath) && !(raw && Array.isArray(raw.leases))) renameSync(storePath, `${storePath}.unreadable-${now}`);
    raw = raw && Array.isArray(raw.leases) ? raw : { leases: [] };
    raw.leases.push(lease);
    writePrivateJson(storePath, raw);
  });
  return lease;
}

export async function updateLease(
  leaseId: string,
  patch: Partial<PaneLease>,
  env?: NodeJS.ProcessEnv,
): Promise<PaneLease | null> {
  const root = getStateRoot(env);
  const lockPath = join(root, "leases.lock");
  const storePath = join(root, "leases.json");

  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<LeaseStoreFile>(storePath) ?? { leases: [] };
    const idx = raw.leases.findIndex((l) => l.leaseId === leaseId);
    if (idx === -1) return null;
    const updated: PaneLease = { ...raw.leases[idx]!, ...patch };
    raw.leases[idx] = updated;
    writePrivateJson(storePath, raw);
    return updated;
  });
}

/**
 * What the peer in one pane was started with: the account, its folder and the sign-in that was checked then.
 * Kept in a file of its own for each pane, apart from the leases. A lease stops giving its holder rights after
 * some hours and shares one file with every other lease. This stays true for as long as that program runs, and
 * nothing that happens to another pane's record can lose it.
 */
export interface AccountBinding {
  blockId: string;
  harness: string;
  account: string;
  /** The folder as a whole path, also when it was the harness's usual one. */
  folder: string;
  usual: boolean;
  /** The provider's number that was signed in there. Never an address or a key. */
  identity: string | null;
  /** Nobody checked the sign-in at the start, so there is nothing to compare with later. */
  unchecked: boolean;
  /** The program the pane was started with, once it is known. Another program in that pane is not this peer. */
  pid?: number;
  /** The folder it was started in. */
  cwd?: string;
  at: string;
}

function bindingPath(blockId: string, env?: NodeJS.ProcessEnv): string {
  return join(getStateRoot(env), "account-bindings", `${blockId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

export function writeAccountBinding(binding: Omit<AccountBinding, "at">, env?: NodeJS.ProcessEnv): void {
  const path = bindingPath(binding.blockId, env);
  const folder = ensurePrivateDir(join(getStateRoot(env), "account-bindings"));
  writePrivateJson(path, { ...binding, at: new Date().toISOString() });
  // Panes come and go, and a pane's name is never used twice. A record is cleared away only when nothing was
  // sent to its pane for two months and the program it names is gone. Each prompt to a pane renews its record,
  // and notes the program that runs there by then, so a pane that is in use keeps its record through restarts.
  try {
    const old = 60 * 24 * 60 * 60 * 1000;
    for (const name of readdirSync(folder)) {
      const file = join(folder, name);
      if (file === path || Date.now() - statSync(file).mtimeMs < old) continue;
      const pid = (readJsonIfExists<Partial<AccountBinding>>(file) ?? {}).pid;
      if (typeof pid !== "number" || getProcessStartSignature(pid) === null) unlinkSync(file);
    }
  } catch {
    // Tidying is never a reason to fail a launch.
  }
}

/** The pane is gone, and a pane's name is never used twice: its record has nothing left to say. */
export function removeAccountBinding(blockId: string, env?: NodeJS.ProcessEnv): void {
  try {
    unlinkSync(bindingPath(blockId, env));
  } catch {
    // Not there, or not ours to remove: closing a pane never fails over its record.
  }
}

/**
 * `none`: this pane's peer was not started on an account by rex-agents. `damaged`: it was, and what it was started
 * with can't be read. The two are never the same answer: the second holds a prompt back.
 */
export function readAccountBinding(
  blockId: string,
  env?: NodeJS.ProcessEnv,
): { state: "none" } | { state: "damaged"; path: string } | { state: "found"; binding: AccountBinding } {
  const path = bindingPath(blockId, env);
  let parsed: Partial<AccountBinding> | null;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<AccountBinding> | null;
  } catch (err) {
    // Not there is no record. Anything else, as a folder that may not be entered, is a record that can't be read.
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { state: "none" } : { state: "damaged", path };
  }
  const whole =
    parsed !== null &&
    typeof parsed === "object" &&
    typeof parsed.harness === "string" &&
    typeof parsed.account === "string" &&
    typeof parsed.folder === "string" &&
    typeof parsed.usual === "boolean" &&
    typeof parsed.unchecked === "boolean" &&
    (parsed.identity === null || typeof parsed.identity === "string") &&
    (parsed.pid === undefined || Number.isInteger(parsed.pid));
  return whole ? { state: "found", binding: parsed as AccountBinding } : { state: "damaged", path };
}

export function listActiveLeases(
  filter?: { serverInstanceId?: string; blockId?: string; ownerBlockId?: string },
  env?: NodeJS.ProcessEnv,
): PaneLease[] {
  const storePath = join(getStateRoot(env), "leases.json");
  const raw = readJsonIfExists<LeaseStoreFile>(storePath) ?? { leases: [] };
  const now = Date.now();
  return raw.leases.filter((l) => {
    if (l.status === "released") return false;
    if (Date.parse(l.expiresAt) <= now) return false;
    if (filter?.serverInstanceId && l.serverInstanceId !== filter.serverInstanceId) return false;
    if (filter?.blockId && l.blockId !== filter.blockId) return false;
    if (filter?.ownerBlockId && l.ownerBlockId !== filter.ownerBlockId) return false;
    return true;
  });
}

// ============================================================================
// 4. Durable Request Ledger (`requests/<id>.json` & `replies/<id>.md`)
// ============================================================================

export type RequestLifecycleStatus =
  | "queued"
  | "delivered"
  | "running"
  | "completed"
  | "blocked"
  | "failed"
  | "timed_out";

export interface PeerRequestRecord {
  requestId: string;
  callerBlockId: string | null;
  callerHarness: string | null;
  targetBlockId: string;
  targetHarness: string;
  targetCwd: string;
  transcriptPath?: string | null;
  screenReply?: boolean;
  targetPid?: number;
  transcriptSessionId?: string;
  transcriptSecondaryPath?: string;
  targetSessionId?: string;
  parentRequestId?: string;
  relay?: { depth: number; maxDepth: number; chain: string[]; serverInstanceId: string; pid: number; start: string };
  transcriptConfidence: "exact" | "inferred" | "none";
  preSendCursor?: Record<string, unknown> | null;
  preSendStatus?: {
    rootState: string;
    rootMessage: string;
    updatedAt?: string | null;
  } | null;
  replyFilePath: string;
  readOnlyMode?: "enforced_by_lease" | "advisory" | "off";
  server?: string;
  isRemoteServer?: boolean;
  status: RequestLifecycleStatus;
  deliveredAt?: string | null;
  fidelity?: "file_drop" | "structured_transcript" | "screen_advisory";
  replyMarkdown?: string;
  blockedKind?: string | null;
  error?: string;
  revision?: number;
  createdAt: string;
  updatedAt: string;
}

export function newRequestId(): string {
  return randomBytes(16).toString("hex");
}

export function getReplyFilePath(requestId: string, env?: NodeJS.ProcessEnv): string {
  const dir = ensurePrivateDir(join(getStateRoot(env), "replies"));
  return join(dir, `${safeFileKey(requestId)}.md`);
}

const LEGACY_MID_TURN_BLOCKED_RE = /^Target \S+ blocked mid-turn on user input \(/;

export function isRequestRecordDelivered(record: PeerRequestRecord): boolean {
  if (record.deliveredAt === null) return false;
  if (typeof record.deliveredAt === "string" && record.deliveredAt.length > 0) return true;
  if (record.preSendCursor != null || record.preSendStatus != null) return true;
  if (record.status === "delivered" || record.status === "running" || record.status === "completed") {
    return true;
  }
  // Legacy mid-turn blocked records created before `deliveredAt` was persisted on non-transcript adapters.
  if (record.status === "blocked" && LEGACY_MID_TURN_BLOCKED_RE.test(record.error ?? "")) {
    return true;
  }
  return false;
}

const TERMINAL_REQUEST_STATUSES = new Set<RequestLifecycleStatus>(["completed", "failed", "timed_out"]);

export interface SaveRequestOptions {
  allowUnblock?: boolean;
}

function applyRequestRecordTransition(
  filePath: string,
  rec: PeerRequestRecord,
  saveOpts?: SaveRequestOptions,
): PeerRequestRecord {
  // Never let a stale update (running timeout, or an overlapping waiter observing pane closure
  // as "failed") overwrite an already-persisted completed reply, nor let a non-terminal status
  // regress an already-terminal record. For `blocked`, preserve a block recorded by a concurrent
  // waiter, while allowing a fresh waiter started after the block (`rec.revision >= existing.revision`
  // with `allowUnblock: true`) to record resumed progress once the user approves the prompt.
  const existing = readJsonIfExists<PeerRequestRecord>(filePath);
  if (existing?.status === "completed" && rec.status !== "completed") {
    return existing;
  }
  if (
    !TERMINAL_REQUEST_STATUSES.has(rec.status) &&
    existing &&
    TERMINAL_REQUEST_STATUSES.has(existing.status)
  ) {
    return existing;
  }
  if (existing?.status === "blocked" && !TERMINAL_REQUEST_STATUSES.has(rec.status) && rec.status !== "blocked") {
    const existingRev = existing.revision ?? 0;
    const candidateRev = rec.revision ?? 0;
    if (!saveOpts?.allowUnblock || !isRequestRecordDelivered(existing) || candidateRev < existingRev) {
      return existing;
    }
  }
  const nextRevision = Math.max(existing?.revision ?? 0, rec.revision ?? 0) + 1;
  const saved: PeerRequestRecord = {
    ...rec,
    revision: nextRevision,
    updatedAt: new Date().toISOString(),
  };
  writePrivateJson(filePath, saved);
  return saved;
}

export function saveRequestRecord(
  rec: PeerRequestRecord,
  env?: NodeJS.ProcessEnv,
  saveOpts?: SaveRequestOptions,
): PeerRequestRecord {
  const dir = ensurePrivateDir(join(getStateRoot(env), "requests"));
  const filePath = join(dir, `${safeFileKey(rec.requestId)}.json`);
  return applyRequestRecordTransition(filePath, rec, saveOpts);
}

export async function saveRequestRecordAtomic(
  rec: PeerRequestRecord,
  env?: NodeJS.ProcessEnv,
  saveOpts?: SaveRequestOptions,
): Promise<PeerRequestRecord> {
  const dir = ensurePrivateDir(join(getStateRoot(env), "requests"));
  const key = safeFileKey(rec.requestId);
  const lockPath = join(dir, `${key}.lock`);
  const filePath = join(dir, `${key}.json`);
  return withFileMutex(lockPath, () => applyRequestRecordTransition(filePath, rec, saveOpts));
}

export function readRequestRecord(
  requestId: string,
  env?: NodeJS.ProcessEnv,
): PeerRequestRecord | null {
  const filePath = join(getStateRoot(env), "requests", `${safeFileKey(requestId)}.json`);
  return readJsonIfExists<PeerRequestRecord>(filePath);
}

export function listRequestRecords(env?: NodeJS.ProcessEnv): PeerRequestRecord[] {
  const dir = join(getStateRoot(env), "requests");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJsonIfExists<PeerRequestRecord>(join(dir, f)))
    .filter((r): r is PeerRequestRecord => Boolean(r))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ============================================================================
// 5. Named Pane Aliases (`aliases.json`, `@name` mention registry)
// ============================================================================

const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_ALIASES = new Set(["all", "self", "local", "new"]);

export interface PaneAliasRecord {
  alias: string;
  blockId: string;
  serverInstanceId: string;
  hostId: string;
  server?: string;
  harness?: string;
  createdAt: string;
  updatedAt: string;
}

interface AliasStoreFile {
  aliases: PaneAliasRecord[];
}

export function normalizeAliasName(raw: string): string {
  const stripped = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!stripped || !ALIAS_RE.test(stripped) || RESERVED_ALIASES.has(stripped)) {
    throw new Error(
      `Invalid alias "${raw}". Use 1-32 alphanumeric, hyphen, or underscore characters (e.g. @reviewer, @backend-api); reserved names (${[...RESERVED_ALIASES].join(", ")}) are disallowed.`,
    );
  }
  return stripped;
}

export async function setPaneAlias(
  input: {
    alias: string;
    blockId: string;
    serverInstanceId: string;
    hostId: string;
    server?: string;
    harness?: string;
  },
  env?: NodeJS.ProcessEnv,
): Promise<PaneAliasRecord> {
  const alias = normalizeAliasName(input.alias);
  const root = getStateRoot(env);
  const lockPath = join(root, "aliases.lock");
  const storePath = join(root, "aliases.json");
  const now = new Date().toISOString();

  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<AliasStoreFile>(storePath) ?? { aliases: [] };
    const existingIdx = raw.aliases.findIndex(
      (a) => a.alias === alias && a.serverInstanceId === input.serverInstanceId,
    );
    const createdAt = existingIdx !== -1 ? raw.aliases[existingIdx]!.createdAt : now;
    const record: PaneAliasRecord = {
      alias,
      blockId: input.blockId,
      serverInstanceId: input.serverInstanceId,
      hostId: input.hostId,
      server: input.server,
      harness: input.harness,
      createdAt,
      updatedAt: now,
    };
    if (existingIdx !== -1) {
      raw.aliases[existingIdx] = record;
    } else {
      raw.aliases.push(record);
    }
    writePrivateJson(storePath, raw);
    return record;
  });
}

function leftPath(blockId: string, env?: NodeJS.ProcessEnv): string {
  return join(getStateRoot(env), "moves", `${blockId.replace(/[^A-Za-z0-9._-]/g, "_")}.left.json`);
}

/** A pane whose conversation was moved to another account, and whose names went with it. */
export function markMovedAway(blockId: string, to: { blockId: string; account: string; aliases?: string[] }, env?: NodeJS.ProcessEnv): void {
  ensurePrivateDir(join(getStateRoot(env), "moves"));
  writePrivateJson(leftPath(blockId, env), { ...to, at: new Date().toISOString() });
}

/** The tab the conversation went to is gone: the pane it came from is the conversation's only place again. */
export function clearMovedAway(blockId: string, env?: NodeJS.ProcessEnv): void {
  try {
    unlinkSync(leftPath(blockId, env));
  } catch {
    // Not there.
  }
}

export function readMovedAway(blockId: string, env?: NodeJS.ProcessEnv): { blockId: string; account: string; aliases: string[] } | null {
  const left = readJsonIfExists<{ blockId?: unknown; account?: unknown; aliases?: unknown }>(leftPath(blockId, env));
  if (!left || typeof left.blockId !== "string" || typeof left.account !== "string") return null;
  return { blockId: left.blockId, account: left.account, aliases: Array.isArray(left.aliases) ? left.aliases.filter((one): one is string => typeof one === "string") : [] };
}

/**
 * Gives every name of one pane to another pane, in one write: all of them or none. Returns the names.
 */
export async function movePaneAliases(
  input: { fromBlockId: string; toBlockId: string; serverInstanceId: string; harness?: string },
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const root = getStateRoot(env);
  const lockPath = join(root, "aliases.lock");
  const storePath = join(root, "aliases.json");
  const now = new Date().toISOString();
  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<AliasStoreFile>(storePath) ?? { aliases: [] };
    const moved: string[] = [];
    for (const record of raw.aliases) {
      if (record.blockId !== input.fromBlockId || record.serverInstanceId !== input.serverInstanceId) continue;
      record.blockId = input.toBlockId;
      if (input.harness) record.harness = input.harness;
      record.updatedAt = now;
      moved.push(record.alias);
    }
    if (moved.length > 0) writePrivateJson(storePath, raw);
    return moved;
  });
}

export async function removePaneAlias(
  rawAlias: string,
  filter?: { serverInstanceId?: string },
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const alias = normalizeAliasName(rawAlias);
  const root = getStateRoot(env);
  const lockPath = join(root, "aliases.lock");
  const storePath = join(root, "aliases.json");

  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<AliasStoreFile>(storePath) ?? { aliases: [] };
    const before = raw.aliases.length;
    raw.aliases = raw.aliases.filter((a) => {
      if (a.alias !== alias) return true;
      if (filter?.serverInstanceId && a.serverInstanceId !== filter.serverInstanceId) return true;
      return false;
    });
    if (raw.aliases.length !== before) {
      writePrivateJson(storePath, raw);
      return true;
    }
    return false;
  });
}

export async function removeAliasesForBlock(
  blockId: string,
  serverInstanceId?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const root = getStateRoot(env);
  const lockPath = join(root, "aliases.lock");
  const storePath = join(root, "aliases.json");

  return withFileMutex(lockPath, () => {
    const raw = readJsonIfExists<AliasStoreFile>(storePath) ?? { aliases: [] };
    const removed: string[] = [];
    raw.aliases = raw.aliases.filter((a) => {
      const matches =
        a.blockId === blockId && (!serverInstanceId || a.serverInstanceId === serverInstanceId);
      if (matches) {
        removed.push(a.alias);
        return false;
      }
      return true;
    });
    if (removed.length > 0) {
      writePrivateJson(storePath, raw);
    }
    return removed;
  });
}

export function listPaneAliases(
  filter?: { serverInstanceId?: string; blockId?: string },
  env?: NodeJS.ProcessEnv,
): PaneAliasRecord[] {
  const storePath = join(getStateRoot(env), "aliases.json");
  const raw = readJsonIfExists<AliasStoreFile>(storePath) ?? { aliases: [] };
  return raw.aliases.filter((a) => {
    if (filter?.serverInstanceId && a.serverInstanceId !== filter.serverInstanceId) return false;
    if (filter?.blockId && a.blockId !== filter.blockId) return false;
    return true;
  });
}
