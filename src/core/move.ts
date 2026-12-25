/**
 * Moves a running conversation to another account.
 *
 * A harness can't change who it is signed in as while it runs. So a move opens a new pane on the other account
 * that resumes a copy of the conversation, and touches nothing else until that pane is up. The conversation
 * it was copied from is never written by two programs, and stays as the way back.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { PermissionProfile } from "../adapters/types.js";
import type { RexClient } from "../rex/client.js";
import { getStateRoot, listPaneAliases, readAccountBinding, setPaneAlias } from "../rex/state.js";
import { ACCOUNT_HARNESSES, decideLaunch, processFolderEnv, readAccounts, shellAccount, usualFolder } from "./accounts.js";
import { confirmPaste } from "./paste.js";
import { discoverAgents, resolveTargetPeer, type DiscoveredAgentPane } from "./discovery.js";
import { CONVERSATIONS, sharesConversations } from "./sharing.js";
import { closeLeasedPanes, openPeerPaneInRex, waitForOpenedPeerPane } from "./spawn.js";
import { realpathSync } from "node:fs";

export interface MoveOptions {
  /** The pane whose conversation moves: an alias, a block or a tab's name. */
  target: string;
  /** The account it moves to. */
  account: string;
  /** Leave a pane that rex-agents started open as well. A person's pane is always left open. */
  keep?: boolean;
  allowCrossRepo?: boolean;
  /** For a pane whose folder the system hides: the lease it was started under. */
  leaseId?: string;
  bootTimeoutMs?: number;
  /** How long the new pane has to stay up before anything else is touched. */
  settleMs?: number;
  /**
   * The target is a block that may be the caller's own pane: an agent moving its own conversation. It is named by
   * its block, never by a label.
   */
  self?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** A move that can't happen at this moment and may a moment later: the pane works, or changed while the copy opened. */
export class NotNow extends Error {}

export interface MoveResult {
  harness: string;
  from: { blockId: string; account: string | null; conversation: string };
  to: { blockId: string; account: string; conversation: string | null; leaseId: string; aliases: string[] };
  /** What became of the pane it moved from. */
  oldPane: "closed" | "left_open";
  /** Why the old pane was left open, when it was meant to be closed. */
  oldPaneNote?: string;
}

/** Harnesses that can start as a copy of a conversation. */
const CAN_FORK = new Set(["claude", "codex"]);

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The folder a conversation was started in, as its own first lines say it. */
export function conversationCwd(path: string): string | null {
  let text = "";
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(256 * 1024);
      text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of text.split("\n").slice(0, 80)) {
    try {
      const row = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
      const cwd = typeof row.cwd === "string" ? row.cwd : typeof row.payload?.cwd === "string" ? row.payload.cwd : null;
      if (cwd) return cwd;
    } catch {
      // A line cut off at the end of what was read, or not a record.
    }
  }
  return null;
}

function stamp(path: string): string {
  try {
    const at = statSync(path);
    return `${at.size}:${at.mtimeMs}`;
  } catch {
    return "gone";
  }
}

function quiet(rex: RexClient, registry: AdapterRegistry, peer: DiscoveredAgentPane): string | null {
  if (peer.state === "working" || peer.state === "blocked" || !peer.isReadyToReceive) {
    return `it is ${peer.blockedKind ? `waiting at a question (${peer.blockedKind})` : peer.state === "working" ? "working" : "not ready"}`;
  }
  if (peer.activeChildTasks.length > 0) return "it has work running in the background";
  const adapter = registry.get(peer.harness)!;
  const screen = rex.captureBlock(peer.blockId, { trim: true, maxChars: 4000 });
  const seen = adapter.classifyScreen(screen, rex.getBlockModes?.(peer.blockId));
  if (seen.state !== "ready") return seen.state === "dialog_blocked" ? "it is waiting at a question" : seen.state === "working" ? "it is working" : "its screen can't be read as waiting for a prompt";
  if (seen.hasUnsentDraft) return "something is typed there and not sent";
  return null;
}

/** The account a running peer is on: what it was started with, or what its own folder says. `null`: can't tell. */
function accountOf(peer: DiscoveredAgentPane, env: NodeJS.ProcessEnv): string | null {
  const bound = readAccountBinding(peer.blockId, env);
  if (bound.state === "found") return bound.binding.account;
  try {
    return shellAccount(peer.harness, processFolderEnv(peer.harness, peer.harnessPid, env)) ?? null;
  } catch {
    return null;
  }
}

function find(rex: RexClient, registry: AdapterRegistry, opts: MoveOptions, env: NodeJS.ProcessEnv): DiscoveredAgentPane {
  if (opts.self) {
    // One's own pane is never found by a name, and never out of reach of its own folder.
    const own = discoverAgents(rex, registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, resolveScreenUuid: true, env })
      .agents.find((one) => one.blockId === opts.target);
    if (!own) throw new Error(`No agent runs in ${opts.target}. Nothing was changed.`);
    return own;
  }
  const discovery = discoverAgents(rex, registry, {
    sessionId: "all",
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: false,
    pinnedLease: opts.leaseId ? { blockId: opts.target, leaseId: opts.leaseId } : undefined,
    includeSelf: true,
    resolveScreenUuid: true,
    env,
  });
  return resolveTargetPeer(discovery, registry, opts.target);
}

/** What a move needs to know, and every reason it can never happen. Whether the pane is quiet is not asked here. */
function check(peer: DiscoveredAgentPane, account: string, env: NodeJS.ProcessEnv) {
  const opts = { account };
  const stop = (why: string): never => {
    throw new Error(`${why} Nothing was changed.`);
  };
  const harness = peer.harness;
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !CAN_FORK.has(harness)) stop(`A ${peer.displayName} conversation can't be moved to another account: only Claude and Codex can start as a copy of a conversation.`);
  if (peer.isForeignHost || peer.isRemoteSsh) stop("That pane runs on another machine.");
  const decision = decideLaunch(harness, { account: opts.account, how: "pane" }, env);
  if (decision.kind === "refused") throw new Error(decision.reason.includes("Nothing was started") ? decision.reason.replace("Nothing was started", "Nothing was changed") : `${decision.reason} Nothing was changed.`);
  // A move spends the account that was named, so nothing less than its recorded sign-in will do.
  if (decision.kind !== "proven" || !decision.launch.checked) stop(`A conversation moves only to an account whose sign-in is the recorded one, and ${harness} for "${opts.account}" can't be shown to be.`);
  const launch = (decision as Extract<typeof decision, { kind: "proven" }>).launch;
  const before = accountOf(peer, env);
  if (before === opts.account) stop(`That pane is already on "${opts.account}".`);

  const transcript = peer.transcript;
  if (transcript.status !== "ready" || transcript.confidence !== "exact" || !transcript.sessionId || !transcript.path) {
    stop(
      transcript.status === "pending_first_turn"
        ? `Nothing has been said in that pane yet, so there is nothing to copy. Say something there first, or start a new one: rex-agents spawn ${harness} --account ${opts.account}.`
        : "Which conversation runs in that pane can't be told for certain.",
    );
  }
  const conversation = transcript.sessionId!;
  const file = transcript.path!;
  const hub = usualFolder(harness, env);
  const kept = real(`${hub}${sep}${CONVERSATIONS[harness]}`);
  if (!real(file).startsWith(kept + sep)) {
    stop(`That conversation is kept in ${dirname(file)}, which "${opts.account}" doesn't share. Only conversations in ${kept} can move.`);
  }
  if (!sharesConversations(harness, hub, launch.folder)) {
    stop(`"${opts.account}" keeps its ${harness} conversations to itself, so it can't open this one. Share them first: rex-agents account share ${opts.account}.`);
  }
  // Claude finds a conversation by the folder it was started in. Codex is told the folder.
  const started = conversationCwd(file);
  const cwd = [started, peer.cwd, peer.lease?.cwd].find((one): one is string => Boolean(one)) ?? null;
  if (!cwd) stop("The folder that conversation works in can't be told.");
  if (harness === "claude" && started && basename(dirname(file)) !== started.replace(/[^a-zA-Z0-9]/g, "-")) {
    stop("That conversation's own record of its folder doesn't match where it is kept, so Claude would not find it.");
  }
  return { harness, launch, before, conversation, file, cwd: cwd! };
}

export async function moveToAccount(rex: RexClient, registry: AdapterRegistry, opts: MoveOptions): Promise<MoveResult> {
  const env = opts.env ?? process.env;
  if (rex.server) throw new Error("account move works on this machine only. Accounts are folders on this machine. Nothing was changed.");

  // 1. Everything is checked before anything opens.
  const peer = find(rex, registry, opts, env);
  const { harness, before, conversation, file, cwd } = check(peer, opts.account, env);
  const busy = quiet(rex, registry, peer);
  if (busy) throw new NotNow(`That pane can't be moved now: ${busy}. Move it when it waits for a prompt with nothing typed. Nothing was changed.`);
  const seenAt = stamp(file);

  // 2. The new pane, on the other account, as a copy of the conversation. A pane a person started in a mode of
  // their own choosing gets the usual permissions: nobody asked here for more.
  const profile: PermissionProfile = peer.lease?.permissionProfile ?? "default";
  const opened = await openPeerPaneInRex(rex, registry, {
    harness,
    cwd,
    account: opts.account,
    forkOf: conversation,
    placement: { kind: "window", name: peer.windowLabel || undefined, sessionId: peer.sessionId },
    permissionProfile: profile,
    ephemeral: false,
    focus: false,
    // The conversation's own folder, which the caller named by naming the pane.
    allowCrossRepo: true,
    bootTimeoutMs: opts.bootTimeoutMs,
    env,
  });
  const undo = async (why: string, later = false): Promise<never> => {
    let left = "";
    try {
      const closed = await closeLeasedPanes(rex, { blockIds: [opened.blockId], includeNeedsHuman: true, registry, env });
      if (!closed.closedBlocks.includes(opened.blockId) && !closed.alreadyClosedBlocks.includes(opened.blockId)) left = ` The new pane ${opened.blockId} could not be closed: close it yourself.`;
    } catch {
      left = ` The new pane ${opened.blockId} could not be closed: close it yourself.`;
    }
    const said = `${why} The pane it was moving from was not touched, and its conversation is as it was.${left}`;
    throw later ? new NotNow(said) : new Error(said);
  };
  let spawned;
  try {
    spawned = await waitForOpenedPeerPane(rex, registry, opened, { harness, account: opts.account, bootTimeoutMs: opts.bootTimeoutMs, env });
  } catch (err) {
    return undo(`The conversation could not be opened on "${opts.account}": ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  // Up is not enough: a harness that can't find or read the conversation says so and leaves a moment later.
  await new Promise((done) => setTimeout(done, opts.settleMs ?? 2500));
  const proc = rex.getBlockProcess(opened.blockId);
  if (proc.last_exit !== null && proc.last_exit !== undefined) {
    return undo(`${peer.displayName} left right after opening the conversation on "${opts.account}" (status ${proc.last_exit}).`);
  }

  // 3. The pane it came from, once more: what was copied must still be all of it.
  let again: DiscoveredAgentPane;
  try {
    again = find(rex, registry, { ...opts, target: peer.blockId, leaseId: peer.lease?.leaseId ?? opts.leaseId }, env);
  } catch {
    return undo("The pane it was moving from can't be found any more.");
  }
  const changed =
    again.harnessPid !== peer.harnessPid || again.transcript.sessionId !== conversation
      ? "another program or conversation runs there now"
      : stamp(file) !== seenAt
        ? "something was said there while the copy was opening"
        : quiet(rex, registry, again);
  if (changed) return undo(`The pane it was moving from changed meanwhile: ${changed}. The copy would not have all of it.`, true);

  // 4. Only now: its names go to the new pane, and a pane rex-agents started is closed.
  const aliases: string[] = [];
  for (const alias of listPaneAliases({ blockId: peer.blockId }, env)) {
    await setPaneAlias({ alias: alias.alias, blockId: opened.blockId, serverInstanceId: opened.serverInstanceId, hostId: opened.hostId, harness }, env);
    aliases.push(alias.alias);
  }
  const result: MoveResult = {
    harness,
    from: { blockId: peer.blockId, account: before, conversation },
    to: { blockId: opened.blockId, account: opts.account, conversation: opened.plan.sessionUuid ?? null, leaseId: spawned.lease.leaseId, aliases },
    oldPane: "left_open",
  };
  if (!peer.lease) {
    result.oldPaneNote = "A person started it, so it is theirs to close.";
    return result;
  }
  if (opts.keep) return result;
  try {
    const closed = await closeLeasedPanes(rex, { blockIds: [peer.blockId], skipIfBusy: true, registry, env });
    if (closed.closedBlocks.includes(peer.blockId) || closed.alreadyClosedBlocks.includes(peer.blockId)) result.oldPane = "closed";
    else result.oldPaneNote = closed.skipped.find((one) => one.blockId === peer.blockId)?.reason ?? "It could not be closed.";
  } catch (err) {
    result.oldPaneNote = err instanceof Error ? err.message : String(err);
  }
  return result;
}

/** Types a prompt into a pane as a person would, and presses Enter only when all of it is seen there. */
export async function tellPane(rex: RexClient, registry: AdapterRegistry, pane: { blockId: string; sessionId: string; harness: string }, text: string): Promise<void> {
  const adapter = registry.get(pane.harness)!;
  const limit = Math.min(262_144, Math.max(6000, text.length * 2 + 4096));
  const capture = () => rex.captureBlock(pane.blockId, { trim: true, maxChars: limit });
  const before = capture();
  await rex.submitText(pane.blockId, text, {
    sessionId: pane.sessionId,
    confirmPaste: () => confirmPaste({ harness: pane.harness, parseComposer: adapter.readComposer?.bind(adapter), text, before, capture, recheck: capture }),
  });
}

export interface QueuedMove {
  blockId: string;
  account: string;
  /** Where the waiter says what became of it. */
  status: string;
  waitSeconds: number;
}

function movesDir(env: NodeJS.ProcessEnv): string {
  const dir = join(getStateRoot(env), "moves");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function statusPath(blockId: string, env: NodeJS.ProcessEnv): string {
  return join(movesDir(env), `${blockId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

export function writeMoveStatus(blockId: string, status: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  writeFileSync(statusPath(blockId, env), JSON.stringify({ blockId, ...status, at: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
}

export function readMoveStatus(blockId: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(statusPath(blockId, env), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * An agent moving its own conversation. It can't move while it works, and it works while it asks. So this checks
 * what can be checked now, then leaves a waiter behind that moves the conversation once the pane waits for a
 * prompt with nothing typed. Only to an account the person marked as one that takes over.
 */
export function queueSelfMove(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: { account: string; then?: string; waitSeconds?: number; cli: string; env?: NodeJS.ProcessEnv },
): QueuedMove {
  const env = opts.env ?? process.env;
  if (rex.server) throw new Error("account move works on this machine only. Accounts are folders on this machine. Nothing was changed.");
  const blockId = env.REX_BLOCK?.trim() || rex.whoami().block_id;
  if (!blockId) throw new Error("This is not a Rex pane, so there is no conversation of its own to move. Nothing was changed.");
  if (readAccounts(env).accounts[opts.account]?.takesOver !== true) {
    const known = Boolean(readAccounts(env).accounts[opts.account]);
    throw new Error(
      known
        ? `"${opts.account}" is not marked as an account that takes over, so an agent may not move itself there on its own. Ask the user. They allow it once with: rex-agents account takeover ${opts.account} on. Nothing was changed.`
        : `No account named "${opts.account}". Nothing was changed.`,
    );
  }
  // Everything that does not depend on the pane being quiet is checked now, so a move that can never happen is
  // refused in words here and not an hour later in a file.
  const peer = find(rex, registry, { target: blockId, account: opts.account, self: true }, env);
  check(peer, opts.account, env);
  const waitSeconds = Math.max(30, Math.min(opts.waitSeconds ?? 1800, 6 * 3600));
  const dir = movesDir(env);
  const safe = blockId.replace(/[^A-Za-z0-9._-]/g, "_");
  const args = [opts.cli, "account", "move", blockId, opts.account, "--waiter", "--wait", String(waitSeconds)];
  if (opts.then?.trim()) {
    const file = join(dir, `${safe}.then.txt`);
    writeFileSync(file, opts.then, { mode: 0o600 });
    args.push("--then-file", file);
  }
  writeMoveStatus(blockId, { state: "waiting", account: opts.account }, env);
  // The waiter is nobody's pane: it must not take this pane for its caller, and it outlives this command.
  const waiterEnv = { ...env };
  for (const name of ["REX_BLOCK", "REX_WINDOW", "REX_AGENTS_DEPTH", "REX_AGENTS_CHAIN"]) delete waiterEnv[name];
  const log = openSync(join(dir, `${safe}.log`), "a", 0o600);
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", log, log], env: waiterEnv, cwd: "/" });
  child.unref();
  closeSync(log);
  return { blockId, account: opts.account, status: statusPath(blockId, env), waitSeconds };
}

/**
 * The waiter's work: try the move until the pane is quiet, twice in a row with nothing said in between, or until
 * the time is up. Then, if asked, tell the new pane what to go on with.
 */
export async function waitAndMove(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: MoveOptions & { waitSeconds: number; then?: string; pollMs?: number },
): Promise<MoveResult & { told?: boolean; toldNote?: string }> {
  const env = opts.env ?? process.env;
  const deadline = Date.now() + opts.waitSeconds * 1000;
  const poll = opts.pollMs ?? 2000;
  let last = "";
  for (;;) {
    try {
      // Quiet once is the end of a step, not of a turn: it has to be quiet twice with nothing said in between.
      const peer = find(rex, registry, { ...opts, self: true }, env);
      const calm = quiet(rex, registry, peer) === null ? `${peer.harnessPid}:${stamp(peer.transcript.path ?? "")}` : "";
      if (calm && calm === last) {
        const moved: MoveResult & { told?: boolean; toldNote?: string } = await moveToAccount(rex, registry, { ...opts, self: true });
        if (opts.then?.trim()) {
          try {
            await tellPane(rex, registry, { blockId: moved.to.blockId, sessionId: peer.sessionId, harness: moved.harness }, opts.then);
            moved.told = true;
          } catch (err) {
            moved.told = false;
            moved.toldNote = err instanceof Error ? err.message : String(err);
          }
        }
        writeMoveStatus(opts.target, { state: "moved", account: opts.account, to: moved.to.blockId, told: moved.told ?? null, note: moved.toldNote ?? null }, env);
        return moved;
      }
      last = calm;
    } catch (err) {
      if (!(err instanceof NotNow)) {
        writeMoveStatus(opts.target, { state: "failed", account: opts.account, why: err instanceof Error ? err.message : String(err) }, env);
        throw err;
      }
      last = "";
    }
    if (Date.now() + poll > deadline) {
      const why = `The pane did not come to rest within ${Math.round(opts.waitSeconds / 60)} minutes, so nothing was moved.`;
      writeMoveStatus(opts.target, { state: "gave_up", account: opts.account, why }, env);
      throw new Error(why);
    }
    await new Promise((done) => setTimeout(done, poll));
  }
}
