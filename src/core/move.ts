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
import { getProcessStartSignature, getStateRoot, listPaneAliases, normalizeAliasName, readAccountBinding, setPaneAlias } from "../rex/state.js";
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
  /** Whether it could be shown that the new pane holds the conversation. Without that, nothing was handed over. */
  verified: boolean;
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

/** Whether a lease or a record that names a program is about the program that runs in the pane now. */
function sameProgram(peer: DiscoveredAgentPane, pid: number | null | undefined, startedAt?: string | null): boolean {
  if (!pid || pid !== peer.harnessPid) return false;
  return !startedAt || startedAt === "alive" || getProcessStartSignature(pid) === startedAt;
}

/** The lease of the pane, when it is still about the program that runs there. A pane restarted by hand is a person's. */
function ownLease(peer: DiscoveredAgentPane) {
  const lease = peer.lease;
  return lease && lease.status === "active" && sameProgram(peer, lease.spawnedPid, lease.spawnedStartSig) ? lease : null;
}

/**
 * The account a running peer is on: what this very program was started with, or what its own folder says where
 * the system shows that. `null`: can't tell. Never the caller's own account in its place.
 */
function accountOf(peer: DiscoveredAgentPane, env: NodeJS.ProcessEnv): string | null {
  const bound = readAccountBinding(peer.blockId, env);
  if (bound.state === "found" && bound.binding.harness === peer.harness && bound.binding.pid === peer.harnessPid) return bound.binding.account;
  try {
    if (!readFileSync(`/proc/${peer.harnessPid}/environ`, "utf8")) return null;
  } catch {
    return null;
  }
  try {
    return shellAccount(peer.harness, processFolderEnv(peer.harness, peer.harnessPid, env)) ?? null;
  } catch {
    return null;
  }
}

function byBlock(rex: RexClient, registry: AdapterRegistry, blockId: string, env: NodeJS.ProcessEnv): DiscoveredAgentPane | undefined {
  return discoverAgents(rex, registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, resolveScreenUuid: true, env }).agents.find((one) => one.blockId === blockId);
}

function find(rex: RexClient, registry: AdapterRegistry, opts: MoveOptions, env: NodeJS.ProcessEnv): DiscoveredAgentPane {
  if (opts.self) {
    // One's own pane is never found by a name, and never out of reach of its own folder.
    const own = byBlock(rex, registry, opts.target, env);
    if (!own) throw new Error(`No agent runs in ${opts.target}. Nothing was changed.`);
    return own;
  }
  // A lease is for a block. A pane that was named by an alias is pinned by the block the alias stands for.
  const named = opts.target.trim().startsWith("@") ? listPaneAliases({ serverInstanceId: rex.whoami().instance_id }, env).find((one) => one.alias === normalizeAliasName(opts.target))?.blockId : undefined;
  const discovery = discoverAgents(rex, registry, {
    sessionId: "all",
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: false,
    pinnedLease: opts.leaseId ? { blockId: named ?? opts.target, leaseId: opts.leaseId } : undefined,
    includeSelf: true,
    resolveScreenUuid: true,
    env,
  });
  const peer = resolveTargetPeer(discovery, registry, named && opts.leaseId ? named : opts.target);
  if (opts.leaseId && peer.lease?.leaseId !== opts.leaseId) throw new Error(`That pane is not under the lease ${opts.leaseId}. Nothing was changed.`);
  return peer;
}

/** How a pane's conversation is known. What a screen shows is not among them: a screen can show any id. */
const KNOWN_BY = new Set(["session_registry", "osc7577_resume_uuid", "resume_argv_uuid", "open_fd_rollout"]);

/** What a move needs to know, and every reason it can never happen. Whether the pane is quiet is not asked here. */
function check(peer: DiscoveredAgentPane, account: string, env: NodeJS.ProcessEnv, allowCrossRepo: boolean) {
  const stop = (why: string): never => {
    throw new Error(`${why} Nothing was changed.`);
  };
  const harness = peer.harness;
  const known = ACCOUNT_HARNESSES[harness];
  if (!known || !CAN_FORK.has(harness)) stop(`A ${peer.displayName} conversation can't be moved to another account: only Claude and Codex can start as a copy of a conversation.`);
  if (peer.isForeignHost || peer.isRemoteSsh) stop("That pane runs on another machine.");
  const decision = decideLaunch(harness, { account, how: "pane" }, env);
  // Only the reason: a move has no "as it is", so that way out is not offered.
  if (decision.kind === "refused") {
    const line = decision.reason.split("\n")[0]!;
    throw new Error(line.includes("Nothing was started") ? line.replace("Nothing was started", "Nothing was changed") : `${line} Nothing was changed.`);
  }
  // A move spends the account that was named, so nothing less than its recorded sign-in will do.
  if (decision.kind !== "proven" || !decision.launch.checked) stop(`A conversation moves only to an account whose sign-in is the recorded one, and ${harness} for "${account}" can't be shown to be.`);
  const launch = (decision as Extract<typeof decision, { kind: "proven" }>).launch;
  const before = accountOf(peer, env);
  if (before === account) stop(`That pane is already on "${account}".`);

  const transcript = peer.transcript;
  if (transcript.status !== "ready" || transcript.confidence !== "exact" || !transcript.sessionId || !transcript.path) {
    stop(
      transcript.status === "pending_first_turn"
        ? `Nothing has been said in that pane yet, so there is nothing to copy. Say something there first, or start a new one: rex-agents spawn ${harness} --account ${account}.`
        : "Which conversation runs in that pane can't be told for certain.",
    );
  }
  if (!KNOWN_BY.has(transcript.evidence)) {
    stop("Which conversation runs in that pane is known only from what its screen shows, and a screen can show another conversation's id.");
  }
  const conversation = transcript.sessionId!;
  const file = transcript.path!;
  const hub = usualFolder(harness, env);
  const kept = real(`${hub}${sep}${CONVERSATIONS[harness]}`);
  if (!real(file).startsWith(kept + sep)) {
    stop(`That conversation is kept in ${dirname(file)}, which "${account}" doesn't share. Only conversations in ${kept} can move.`);
  }
  if (!sharesConversations(harness, hub, launch.folder)) {
    stop(`"${account}" keeps its ${harness} conversations to itself, so it can't open this one. Share them first: rex-agents account share ${account}.`);
  }
  // Where the copy starts: where the pane works now. The conversation's own first lines say where it began,
  // which may be a folder it left long ago, and one the caller was never let into.
  const started = conversationCwd(file);
  const lease = ownLease(peer);
  const live = peer.cwd?.trim() || lease?.cwd || null;
  let cwd: string | null;
  if (harness === "claude") {
    // Claude finds a conversation only from the folder it was begun in.
    if (!started || basename(dirname(file)) !== started.replace(/[^a-zA-Z0-9]/g, "-")) {
      stop("That conversation's own record of its folder doesn't match where it is kept, so Claude would not find it.");
    }
    if (live && real(live) !== real(started!)) {
      stop(`That pane works in ${live}, and its conversation is kept for ${started}. Claude would not find it from there.`);
    }
    cwd = started;
  } else {
    cwd = live ?? started;
  }
  if (!cwd) stop("The folder that conversation works in can't be told.");
  // The pane was found within what the caller may reach, so a copy in the very folder it works in is too. A
  // folder that is known only from the conversation's own words needs the caller's say.
  const reach = allowCrossRepo || (live !== null && real(live) === real(cwd!));
  return { harness, launch, before, conversation, file, cwd: cwd!, lease, reach };
}

/** What shows that the new pane runs a copy of that conversation, and not something else that happens to be up. */
function isTheCopy(rex: RexClient, harness: string, blockId: string, conversation: string, copyId: string | undefined): boolean {
  if (harness === "claude") {
    // Claude tells the terminal itself which conversation it runs. The id it was asked to use proves nothing.
    return Boolean(copyId) && rex.getBlockResumeRecords(blockId).some((one) => (one.command ?? []).includes(copyId!));
  }
  // Codex gives a copy an id of its own that nobody knows beforehand, and says on its screen what it copied.
  const screen = rex.captureBlock(blockId, { trim: true, maxChars: 8000 });
  return new RegExp(`forked from\\s+${conversation.replace(/[^0-9a-f-]/gi, "")}`, "i").test(screen);
}

export async function moveToAccount(rex: RexClient, registry: AdapterRegistry, opts: MoveOptions): Promise<MoveResult> {
  const env = opts.env ?? process.env;
  if (rex.server) throw new Error("account move works on this machine only. Accounts are folders on this machine. Nothing was changed.");

  // 1. Everything is checked before anything opens.
  const peer = find(rex, registry, opts, env);
  const { harness, launch, before, conversation, file, cwd, lease, reach } = check(peer, opts.account, env, Boolean(opts.self || opts.allowCrossRepo));
  const busy = quiet(rex, registry, peer);
  if (busy) throw new NotNow(`That pane can't be moved now: ${busy}. Move it when it waits for a prompt with nothing typed. Nothing was changed.`);
  const seenAt = stamp(file);

  // 2. The new pane, on the other account, as a copy of the conversation. Only a pane that rex-agents started,
  // and that still runs what it started, passes its permissions on. Anything else gets the usual ones.
  const profile: PermissionProfile = lease?.permissionProfile ?? "default";
  const opened = await openPeerPaneInRex(rex, registry, {
    harness,
    cwd,
    account: opts.account,
    forkOf: conversation,
    placement: { kind: "window", name: peer.windowLabel || undefined, sessionId: peer.sessionId },
    permissionProfile: profile,
    ephemeral: false,
    focus: false,
    allowCrossRepo: reach,
    bootTimeoutMs: opts.bootTimeoutMs,
    env,
  });
  const undo = async (why: string, later = false): Promise<never> => {
    // Somebody may have begun to type in the new tab. Then it is theirs, and it stays.
    let left = ` The new tab ${opened.blockId} is closed.`;
    try {
      const typed = registry.get(harness)!.classifyScreen(rex.captureBlock(opened.blockId, { trim: true, maxChars: 4000 }), rex.getBlockModes?.(opened.blockId)).hasUnsentDraft;
      if (typed) left = ` Something is typed in the new tab ${opened.blockId} and not sent, so it was left open. Close it yourself.`;
      else {
        const closed = await closeLeasedPanes(rex, { blockIds: [opened.blockId], includeNeedsHuman: true, registry, env });
        if (!closed.closedBlocks.includes(opened.blockId) && !closed.alreadyClosedBlocks.includes(opened.blockId)) left = ` The new tab ${opened.blockId} could not be closed: close it yourself.`;
      }
    } catch {
      left = ` The new tab ${opened.blockId} could not be closed: close it yourself.`;
    }
    const said = `${why} The pane it was moving from was not touched.${left}`;
    throw later ? new NotNow(said) : new Error(said);
  };
  let spawned;
  try {
    spawned = await waitForOpenedPeerPane(rex, registry, opened, { harness, account: opts.account, bootTimeoutMs: opts.bootTimeoutMs, env });
  } catch (err) {
    // What the start says about leaving the pane open is about a start by hand. Here it is closed again.
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.replace(/ Leaving pane open.*$/, "").replace(/ To close this lease.*$/, "").replace(/:$/, ".");
    return undo(`The conversation could not be opened on "${opts.account}": ${first}`);
  }
  const result: MoveResult = {
    harness,
    from: { blockId: peer.blockId, account: before, conversation },
    to: { blockId: opened.blockId, account: opts.account, conversation: opened.plan.sessionUuid ?? null, leaseId: spawned.lease.leaseId, aliases: [] },
    oldPane: "left_open",
    verified: true,
  };
  let moved: string[] = [];
  const aliasesOf = (blockId: string) => listPaneAliases({ blockId, serverInstanceId: opened.serverInstanceId }, env);
  try {
    // Up is not enough: a harness that can't find or read the conversation says so and leaves a moment later.
    await new Promise((done) => setTimeout(done, opts.settleMs ?? 2500));
    const proc = rex.getBlockProcess(opened.blockId);
    if (proc.last_exit !== null && proc.last_exit !== undefined) {
      return await undo(`${peer.displayName} left right after opening the conversation on "${opts.account}" (status ${proc.last_exit}).`);
    }
    // 3. The new pane, once more: the same program that was started, on the same sign-in that was checked.
    const copy = byBlock(rex, registry, opened.blockId, env);
    if (!copy || !sameProgram(copy, spawned.lease.spawnedPid, spawned.lease.spawnedStartSig)) {
      return await undo(`Another program runs in the new tab than the one that was started there.`);
    }
    const now = decideLaunch(harness, { account: opts.account, how: "pane" }, env);
    if (now.kind !== "proven" || !now.launch.checked || now.launch.identity !== launch.identity || real(now.launch.folder) !== real(launch.folder)) {
      return await undo(`The sign-in or the settings of "${opts.account}" changed while the copy was opening.`);
    }
    if (!isTheCopy(rex, harness, opened.blockId, conversation, opened.plan.sessionUuid)) {
      // It is up, and nothing shows that it holds the conversation. Then nothing is handed over to it: the pane
      // it came from keeps its names and stays open, and a person looks.
      result.verified = false;
      result.oldPaneNote = `The new tab is up, but nothing shows that it holds the conversation, so nothing was handed over to it. Look at ${opened.blockId}: keep it or close it.`;
      return result;
    }
    // 4. The pane it came from, once more: what was copied must still be all of it.
    const again = byBlock(rex, registry, peer.blockId, env);
    if (!again) return await undo("The pane it was moving from can't be found any more.");
    const changed =
      again.harnessPid !== peer.harnessPid || again.transcript.sessionId !== conversation
        ? "another program or conversation runs there now"
        : stamp(file) !== seenAt
          ? "something was said there while the copy was opening"
          : quiet(rex, registry, again);
    if (changed) return await undo(`The pane it was moving from changed meanwhile: ${changed}. The copy would not have all of it.`, true);

    // 5. Only now its names go to the new pane. All of them or none: one that can't be moved takes the others back.
    for (const alias of aliasesOf(peer.blockId)) {
      await setPaneAlias({ alias: alias.alias, blockId: opened.blockId, serverInstanceId: opened.serverInstanceId, hostId: opened.hostId, harness }, env);
      moved.push(alias.alias);
    }
  } catch (err) {
    if (err instanceof NotNow || (err instanceof Error && err.message.includes("was not touched"))) throw err;
    for (const alias of moved) {
      try {
        await setPaneAlias({ alias, blockId: peer.blockId, serverInstanceId: opened.serverInstanceId, hostId: opened.hostId, harness }, env);
      } catch {
        // Said below: the name is named, so it can be set by hand.
      }
    }
    const back = moved.length ? ` Its names (${moved.map((one) => `@${one}`).join(", ")}) were given back to it; check with: rex-agents alias list.` : "";
    moved = [];
    return undo(`The move stopped half way: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}.${back}`);
  }
  result.to.aliases = moved;

  // 6. A pane that rex-agents started is closed, unless something was said there since the copy was made.
  if (!lease) {
    result.oldPaneNote = "A person started it, so it is theirs to close.";
    return result;
  }
  if (opts.keep) return result;
  if (stamp(file) !== seenAt) {
    result.oldPaneNote = "Something was said there after the copy was made, and that is not in the copy. It was left open.";
    return result;
  }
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
  check(peer, opts.account, env, true);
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
        if (opts.then?.trim() && moved.verified) {
          try {
            await tellPane(rex, registry, { blockId: moved.to.blockId, sessionId: peer.sessionId, harness: moved.harness }, opts.then);
            moved.told = true;
          } catch (err) {
            moved.told = false;
            moved.toldNote = err instanceof Error ? err.message : String(err);
          }
        }
        writeMoveStatus(opts.target, { state: moved.verified ? "moved" : "unverified", account: opts.account, to: moved.to.blockId, told: moved.told ?? null, note: moved.toldNote ?? moved.oldPaneNote ?? null }, env);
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
