/**
 * Moves a running conversation to another account.
 *
 * A harness can't change who it is signed in as while it runs. So a move opens a new pane on the other account
 * that resumes a copy of the conversation, and touches nothing else until that pane is up. The conversation
 * it was copied from is never written by two programs, and stays as the way back.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { PermissionProfile } from "../adapters/types.js";
import type { RexClient } from "../rex/client.js";
import { getProcessStartSignature, getStateRoot, listActiveLeases, listPaneAliases, normalizeAliasName, readAccountBinding, registerPaneSession, setPaneAlias } from "../rex/state.js";
import { extractResumeUuidFromCommand } from "../adapters/claude.js";
import { ACCOUNT_HARNESSES, decideLaunch, processFolderEnv, readAccounts, recheckAccount, shellAccount, usualFolder } from "./accounts.js";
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
  /**
   * Close the pane it came from, when rex-agents started it. Without this every pane stays open: whether the
   * copy's first reply works is known only after it. A person's pane is never closed.
   */
  close?: boolean;
  /** The account's folder and recorded sign-in as they were when the move was asked for. Another one stops it. */
  expect?: { folder: string; identity: string | null };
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
  /** Something was said in the pane it came from after the copy was made. The copy doesn't have it. */
  diverged?: boolean;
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
  // A pane whose folder the system hides (Codex on Linux) is found only through its lease. A pane that was named
  // by its alias and has one is pinned by it without being asked: the alias and the lease are one owner's.
  const leaseId = opts.leaseId ?? (named ? listActiveLeases({ blockId: named }, env)[0]?.leaseId : undefined);
  const discovery = discoverAgents(rex, registry, {
    sessionId: "all",
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: false,
    pinnedLease: leaseId ? { blockId: named ?? opts.target, leaseId } : undefined,
    includeSelf: true,
    resolveScreenUuid: true,
    env,
  });
  const peer = resolveTargetPeer(discovery, registry, named && leaseId ? named : opts.target);
  if (opts.leaseId && ownLease(peer)?.leaseId !== opts.leaseId) throw new Error(`That pane is not under the lease ${opts.leaseId}. Nothing was changed.`);
  return peer;
}

/** How a pane's conversation is known. What a screen shows is not among them: a screen can show any id. */
const KNOWN_BY = new Set(["session_registry", "osc7577_resume_uuid", "resume_argv_uuid", "open_fd_rollout"]);

/** What a move needs to know, and every reason it can never happen. Whether the pane is quiet is not asked here. */
function check(rex: RexClient, peer: DiscoveredAgentPane, account: string, env: NodeJS.ProcessEnv, allowCrossRepo: boolean, expect?: MoveOptions["expect"]) {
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
  if (expect && (launch.identity !== expect.identity || real(launch.folder) !== real(expect.folder))) {
    stop(`"${account}" is another folder or another sign-in than when this move was asked for.`);
  }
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
  if (harness === "claude") {
    // A conversation can be changed inside a running Claude. Then what was registered at its start is the old
    // one, and what Claude tells the terminal now is the one on its screen.
    const told = rex.getBlockResumeRecords(peer.blockId)
      .filter((one) => !one.owner?.pid || one.owner.pid === peer.harnessPid)
      .map((one) => extractResumeUuidFromCommand(one.command))
      .filter((one): one is string => Boolean(one));
    if (told.length > 0 && !told.includes(conversation)) {
      stop("That pane was started with one conversation and reports another now, so it can't be told for certain which one runs there.");
    }
  }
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
  const reach = allowCrossRepo || (peer.withinCallerRepo && live !== null && real(live) === real(cwd!));
  return { harness, launch, before, conversation, file, cwd: cwd!, lease, reach };
}

/** The copy that Codex made of a conversation: Codex writes it down at once, with what it was copied from. */
function codexCopy(hub: string, conversation: string, since: number): { id: string; path: string } | null {
  const days = [new Date(since - 86_400_000), new Date(since), new Date(since + 86_400_000)].map((day) =>
    join(hub, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")));
  for (const dir of [...new Set(days)]) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      try {
        if (statSync(path).mtimeMs < since - 5000) continue;
        const fd = openSync(path, "r");
        let first: string;
        try {
          const buffer = Buffer.alloc(512 * 1024);
          first = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").split("\n", 1)[0] ?? "";
        } finally {
          closeSync(fd);
        }
        const meta = (JSON.parse(first) as { payload?: { id?: unknown; forked_from_id?: unknown } }).payload;
        if (meta && meta.forked_from_id === conversation && typeof meta.id === "string" && meta.id !== conversation) return { id: meta.id, path };
      } catch {
        // Not a conversation's file, or one that is being written.
      }
    }
  }
  return null;
}

/**
 * What shows that the new pane runs a copy of that conversation, and not something else that happens to be up.
 * Returns the copy's own id, or `null` when nothing shows it.
 */
function theCopy(rex: RexClient, harness: string, pane: { blockId: string; pid: number }, conversation: string, asked: string | undefined, hub: string, since: number): { id: string; path?: string } | null {
  if (harness === "claude") {
    // Claude tells the terminal itself which conversation it runs, and it leaves when it can't find the one it
    // was to copy. The id it was asked to use proves nothing until the program that runs there reports it.
    const told = rex.getBlockResumeRecords(pane.blockId).some((one) => (!one.owner?.pid || one.owner.pid === pane.pid) && extractResumeUuidFromCommand(one.command) === asked);
    return asked && asked !== conversation && told ? { id: asked } : null;
  }
  // Codex gives a copy an id nobody knows beforehand, and writes the copy down with what it was copied from.
  // What its screen says is not asked: a screen can say anything.
  return codexCopy(hub, conversation, since);
}

export async function moveToAccount(rex: RexClient, registry: AdapterRegistry, opts: MoveOptions): Promise<MoveResult> {
  const env = opts.env ?? process.env;
  if (rex.server) throw new Error("account move works on this machine only. Accounts are folders on this machine. Nothing was changed.");

  // 1. Everything is checked before anything opens.
  const peer = find(rex, registry, opts, env);
  const { harness, launch, before, conversation, file, cwd, lease, reach } = check(rex, peer, opts.account, env, Boolean(opts.self || opts.allowCrossRepo), opts.expect);
  const busy = quiet(rex, registry, peer);
  if (busy) throw new NotNow(`That pane can't be moved now: ${busy}. Move it when it waits for a prompt with nothing typed. Nothing was changed.`);
  const seenAt = stamp(file);
  const since = Date.now();

  // 2. The new pane, on the other account, as a copy of the conversation. Only a pane that rex-agents started,
  // and that still runs what it started, passes its permissions on. Anything else gets the usual ones.
  // A pane that can be seen to run read-only gets a read-only copy, whoever started it and however old its lease.
  const profile: PermissionProfile = peer.privilege === "read-only" ? "read-only" : (lease?.permissionProfile ?? "default");
  const opened = await openPeerPaneInRex(rex, registry, {
    harness,
    cwd,
    account: opts.account,
    forkOf: conversation,
    // The old tab stays, so the new one says which account it is on: two tabs of one name can't be told apart.
    placement: { kind: "window", name: `${peer.windowLabel || peer.displayName} (${opts.account})`, sessionId: peer.sessionId },
    permissionProfile: profile,
    ephemeral: false,
    focus: false,
    allowCrossRepo: reach,
    bootTimeoutMs: opts.bootTimeoutMs,
    env,
  });
  const undo = async (why: string, later = false, cameUp = true): Promise<never> => {
    // Somebody may have begun to type in the new tab, or sent it something. Then it is theirs, and it stays.
    let left = ` The new tab ${opened.blockId} is closed.`;
    let stays = false;
    try {
      const typed = registry.get(harness)!.classifyScreen(rex.captureBlock(opened.blockId, { trim: true, maxChars: 4000 }), rex.getBlockModes?.(opened.blockId)).hasUnsentDraft;
      if (typed) {
        stays = true;
        left = ` Something is typed in the new tab ${opened.blockId} and not sent, so it was left open. Close it yourself.`;
      } else {
        // A tab that came up may have been given work since. One that never came up, as at a question on its way
        // up, has nothing to lose.
        const closed = await closeLeasedPanes(rex, { blockIds: [opened.blockId], includeNeedsHuman: true, skipIfBusy: cameUp, registry, env });
        if (!closed.closedBlocks.includes(opened.blockId) && !closed.alreadyClosedBlocks.includes(opened.blockId)) {
          stays = true;
          left = ` The new tab ${opened.blockId} was left open (${closed.skipped.find((one) => one.blockId === opened.blockId)?.reason ?? "it could not be closed"}). Close it yourself.`;
        }
      }
    } catch {
      stays = true;
      left = ` The new tab ${opened.blockId} could not be closed: close it yourself.`;
    }
    const said = `${why} The pane it was moving from was not touched.${left}`;
    // A tab that stays is a reason to stop for good: trying again would leave another one.
    throw later && !stays ? new NotNow(said) : new Error(said);
  };
  let spawned;
  try {
    spawned = await waitForOpenedPeerPane(rex, registry, opened, { harness, account: opts.account, bootTimeoutMs: opts.bootTimeoutMs, env });
  } catch (err) {
    // What the start says about leaving the pane open is about a start by hand. Here it is closed again.
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.replace(/ Leaving pane open.*$/, "").replace(/ To close this lease.*$/, "").replace(/:$/, ".");
    return undo(`The conversation could not be opened on "${opts.account}": ${first}`, false, false);
  }
  const result: MoveResult = {
    harness,
    from: { blockId: peer.blockId, account: before, conversation },
    to: { blockId: opened.blockId, account: opts.account, conversation: null, leaseId: spawned.lease.leaseId, aliases: [] },
    oldPane: "left_open",
    verified: true,
  };
  const moved: string[] = [];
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
    const now = decideLaunch(harness, { account: opts.account, how: "pane", cwd }, env);
    if (now.kind !== "proven" || !now.launch.checked || now.launch.identity !== launch.identity || real(now.launch.folder) !== real(launch.folder)) {
      return await undo(`The sign-in or the settings of "${opts.account}" changed while the copy was opening.`);
    }
    const shown = theCopy(rex, harness, { blockId: opened.blockId, pid: copy.harnessPid }, conversation, opened.plan.sessionUuid, usualFolder(harness, env), since);
    if (!shown) {
      // It is up, and nothing shows that it holds the conversation. Then nothing is handed over to it: the pane
      // it came from keeps its names and stays open, and a person looks.
      result.verified = false;
      result.oldPaneNote = `The new tab is up, but nothing shows that it holds the conversation, so nothing was handed over to it. Look at ${opened.blockId}: keep it or close it.`;
      return result;
    }
    result.to.conversation = shown.id;
    // From here on, what is read for the new pane is the copy's own conversation, never the one it came from.
    if (shown.path) registerPaneSession({ blockId: opened.blockId, pid: copy.harnessPid, harness, sessionId: shown.id, transcriptPath: shown.path, cwd }, env);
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
    const back: string[] = [];
    const lost: string[] = [];
    for (const alias of moved) {
      try {
        // Only a name that still stands for the new tab is given back: somebody may have given it away since.
        if (aliasesOf(opened.blockId).some((one) => one.alias === alias)) {
          await setPaneAlias({ alias, blockId: peer.blockId, serverInstanceId: opened.serverInstanceId, hostId: opened.hostId, harness }, env);
          back.push(alias);
        }
      } catch {
        lost.push(alias);
      }
    }
    const names = (list: string[]) => list.map((one) => `@${one}`).join(", ");
    const said = (back.length ? ` Given back to it: ${names(back)}.` : "") + (lost.length ? ` Could not be given back, and still stands for the new tab: ${names(lost)}. Set it by hand: rex-agents alias set NAME ${peer.blockId}.` : "");
    return undo(`The move stopped half way: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}.${said}`);
  }
  result.to.aliases = moved;

  // 6. What was said in the pane it came from since the copy was made is not in the copy. That is said, and such
  // a pane is never closed.
  if (stamp(file) !== seenAt) {
    result.diverged = true;
    result.oldPaneNote = "Something was said there after the copy was made, and that is not in the copy. Say it again in the new tab.";
    return result;
  }
  if (!lease) {
    result.oldPaneNote = "A person started it, so it is theirs to close.";
    return result;
  }
  if (!opts.close) {
    result.oldPaneNote = `Close it once the copy has answered: rex-agents close ${peer.blockId}. Until then it is the way back.`;
    return result;
  }
  try {
    const closed = await closeLeasedPanes(rex, { blockIds: [peer.blockId], skipIfBusy: true, registry, env });
    if (closed.closedBlocks.includes(peer.blockId) || closed.alreadyClosedBlocks.includes(peer.blockId)) {
      result.oldPane = "closed";
      delete result.oldPaneNote;
    } else result.oldPaneNote = closed.skipped.find((one) => one.blockId === peer.blockId)?.reason ?? "It could not be closed.";
  } catch (err) {
    result.oldPaneNote = err instanceof Error ? err.message : String(err);
  }
  return result;
}

/**
 * Types a prompt into the new tab as a person would. Only into the very program that was shown to hold the copy,
 * while it waits for a prompt with nothing typed, on the sign-in it was started with; and Enter is pressed only
 * when all of the text is seen there and the same program still waits.
 */
export async function tellPane(
  rex: RexClient,
  registry: AdapterRegistry,
  pane: { blockId: string; harness: string; pid: number; startedAt?: string | null },
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const adapter = registry.get(pane.harness)!;
  const limit = Math.min(262_144, Math.max(6000, text.length * 2 + 4096));
  const capture = () => rex.captureBlock(pane.blockId, { trim: true, maxChars: limit });
  const look = (pasted: boolean): DiscoveredAgentPane => {
    const screen = capture();
    const now = byBlock(rex, registry, pane.blockId, env);
    if (!now || !sameProgram(now, pane.pid, pane.startedAt)) throw new Error("another program runs in the new tab now");
    const bound = readAccountBinding(pane.blockId, env);
    if (bound.state !== "found") throw new Error("the record of the account the new tab was started on is gone");
    recheckAccount(pane.harness, bound.binding, env);
    if (now.state === "working" || now.state === "blocked" || now.blockedKind) throw new Error("the new tab is busy or waits at a question");
    const seen = adapter.classifyScreen(screen, rex.getBlockModes?.(pane.blockId));
    if (seen.state !== "ready") throw new Error("the new tab does not wait for a prompt");
    if (!pasted && seen.hasUnsentDraft) throw new Error("something is typed in the new tab already");
    return now;
  };
  const target = look(false);
  const before = capture();
  await rex.submitText(pane.blockId, text, {
    sessionId: target.sessionId,
    confirmPaste: () => confirmPaste({ harness: pane.harness, parseComposer: adapter.readComposer?.bind(adapter), text, before, capture, recheck: () => (look(true), capture()) }),
  });
}

/** A move an agent asked for, of its own conversation. Written when it is asked for, used once by its waiter. */
export interface MoveRequest {
  id: string;
  blockId: string;
  account: string;
  harness: string;
  /** The program and the conversation the move was asked for. Another one in that pane later is not moved. */
  pid: number;
  startedAt: string | null;
  conversation: string;
  /** The account's folder and recorded sign-in then. */
  folder: string;
  identity: string | null;
  thenFile?: string;
  /** After this moment nothing is moved any more. */
  deadline: number;
  waiter?: { pid: number; startedAt: string | null };
}

export interface QueuedMove {
  id: string;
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

const safe = (blockId: string) => blockId.replace(/[^A-Za-z0-9._-]/g, "_");
const statusPath = (blockId: string, env: NodeJS.ProcessEnv) => join(movesDir(env), `${safe(blockId)}.json`);
const requestPath = (blockId: string, env: NodeJS.ProcessEnv) => join(movesDir(env), `${safe(blockId)}.request.json`);
const arrivedPath = (blockId: string, env: NodeJS.ProcessEnv) => join(movesDir(env), `${safe(blockId)}.arrived.json`);

function writeWhole(path: string, value: unknown): void {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

function readWhole<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

const running = (who: { pid: number; startedAt: string | null } | undefined): boolean => {
  if (!who) return false;
  const now = getProcessStartSignature(who.pid);
  return now !== null && (!who.startedAt || who.startedAt === "alive" || now === "alive" || now === who.startedAt);
};

export function writeMoveStatus(blockId: string, status: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  writeWhole(statusPath(blockId, env), { blockId, ...status, at: new Date().toISOString() });
}

/** What became of this pane's last move of its own. A move that still says "waiting" with no waiter left has failed. */
export function readMoveStatus(blockId: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  const status = readWhole<Record<string, unknown>>(statusPath(blockId, env));
  if (status?.state !== "waiting") return status;
  const request = readWhole<MoveRequest>(requestPath(blockId, env));
  if (request && request.id === status.id && running(request.waiter) && Date.now() < request.deadline) return status;
  return { ...status, state: "failed", why: "The waiter that was to move it is gone, so nothing was moved. Ask for the move again." };
}

function forget(request: MoveRequest, env: NodeJS.ProcessEnv): void {
  for (const path of [request.thenFile, requestPath(request.blockId, env)]) {
    if (!path) continue;
    try {
      // Only what belongs to this very request: a later one may stand there by now.
      if (path === request.thenFile || readWhole<MoveRequest>(path)?.id === request.id) rmSync(path);
    } catch {
      // Gone already.
    }
  }
}

/** May agents move their own work to this account? Asked at every step, so taking the word back stops a move. */
function allowed(account: string, env: NodeJS.ProcessEnv): void {
  const note = readAccounts(env);
  if (!note.accounts[account]) throw new Error(`No account named "${account}". Nothing was changed.`);
  if (note.accounts[account]!.takesOver !== true) {
    throw new Error(
      `"${account}" is not marked as an account that takes over, so an agent may not move itself there on its own. Ask the user. ` +
        `They allow it themselves, in a terminal, with: rex-agents account takeover ${account} on. Nothing was changed.`,
    );
  }
}

/** How long a conversation that was moved here by its agent stays where it is: no moving on, and no moving back. */
const ONE_HOP_MS = 6 * 3600 * 1000;

/**
 * An agent moving its own conversation. It can't move while it works, and it works while it asks. So this checks
 * what can be checked now, then leaves a waiter behind that moves the conversation once the pane waits for a
 * prompt with nothing typed. Only to an account the person marked as one that takes over, one move at a time,
 * and never a conversation that an agent moved here a moment ago.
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
  allowed(opts.account, env);
  const waitSeconds = opts.waitSeconds ?? 1800;
  if (!Number.isFinite(waitSeconds) || waitSeconds < 30 || waitSeconds > 6 * 3600) {
    throw new Error("--wait is a number of seconds between 30 and 21600. Nothing was changed.");
  }
  const arrived = readWhole<{ at: number; from: string }>(arrivedPath(blockId, env));
  if (arrived && Date.now() - arrived.at < ONE_HOP_MS) {
    throw new Error(
      `This conversation was moved here ${Math.max(1, Math.round((Date.now() - arrived.at) / 60000))} minutes ago, from "${arrived.from}". ` +
        `It is not moved on or back on its own: tell the user that this account is running out too. Nothing was changed.`,
    );
  }
  // Everything that does not depend on the pane being quiet is checked now, so a move that can never happen is
  // refused in words here and not an hour later in a file.
  const peer = find(rex, registry, { target: blockId, account: opts.account, self: true }, env);
  const { harness, launch, conversation } = check(rex, peer, opts.account, env, true);
  // This command runs inside the agent's own pane, so its shell is on the agent's account. That holds also
  // where the system shows nobody's folder, and a move onto the account it is on would only read it all again.
  let here: string | undefined;
  try {
    here = shellAccount(harness, env);
  } catch {
    here = undefined;
  }
  const told = env[ACCOUNT_HARNESSES[harness]!.variable]?.trim();
  if (here === opts.account || (told && real(told) === real(launch.folder))) {
    throw new Error(`This pane is already on "${opts.account}". Nothing was changed.`);
  }
  const request: MoveRequest = {
    id: randomBytes(8).toString("hex"),
    blockId,
    account: opts.account,
    harness,
    pid: peer.harnessPid,
    startedAt: getProcessStartSignature(peer.harnessPid),
    conversation,
    folder: launch.folder,
    identity: launch.identity,
    deadline: Date.now() + waitSeconds * 1000,
  };
  // One move of a pane at a time. A request whose waiter is gone or whose time is up is nobody's any more.
  const path = requestPath(blockId, env);
  const before = readWhole<MoveRequest>(path);
  if (before && running(before.waiter) && Date.now() < before.deadline) {
    throw new Error(`A move of this pane to "${before.account}" is already waiting. How it goes: rex-agents account move --status. Nothing was changed.`);
  }
  if (before || readWhole<unknown>(path) !== null) {
    try {
      rmSync(path);
    } catch {
      // Gone already.
    }
  }
  try {
    writeFileSync(path, JSON.stringify(request), { mode: 0o600, flag: "wx" });
  } catch {
    throw new Error("A move of this pane was asked for at this very moment. How it goes: rex-agents account move --status. Nothing was changed.");
  }
  const dir = movesDir(env);
  try {
    if (opts.then?.trim()) {
      request.thenFile = join(dir, `${safe(blockId)}.${request.id}.then.txt`);
      writeFileSync(request.thenFile, opts.then, { mode: 0o600, flag: "wx" });
    }
    // The waiter is nobody's pane: it must not take this pane for its caller, and it outlives this command.
    const waiterEnv = { ...env };
    for (const name of ["REX_BLOCK", "REX_WINDOW", "REX_AGENTS_DEPTH", "REX_AGENTS_CHAIN"]) delete waiterEnv[name];
    const log = openSync(join(dir, `${safe(blockId)}.log`), "a", 0o600);
    let child;
    try {
      child = spawn(process.execPath, [opts.cli, "account", "move", "--waiter", blockId, "--request", request.id], { detached: true, stdio: ["ignore", log, log], env: waiterEnv });
    } finally {
      closeSync(log);
    }
    if (!child.pid) throw new Error("The waiter could not be started.");
    child.unref();
    request.waiter = { pid: child.pid, startedAt: getProcessStartSignature(child.pid) };
    writeWhole(path, request);
    writeMoveStatus(blockId, { id: request.id, state: "waiting", account: opts.account }, env);
  } catch (err) {
    forget(request, env);
    throw new Error(`${err instanceof Error ? err.message : String(err)} Nothing was moved.`);
  }
  return { id: request.id, blockId, account: opts.account, status: statusPath(blockId, env), waitSeconds };
}

/**
 * The waiter's work, for one request that `queueSelfMove` wrote: wait until the pane was quiet twice in a row
 * with nothing said in between, move, and tell the new tab what to go on with. Before every try it asks again
 * whether the person still allows it, whether the time is up, and whether the pane still runs the program and
 * the conversation the move was asked for.
 */
export async function waitAndMove(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: { blockId: string; requestId: string; pollMs?: number; settleMs?: number; bootTimeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<MoveResult & { told?: boolean; toldNote?: string }> {
  const env = opts.env ?? process.env;
  const request = readWhole<MoveRequest>(requestPath(opts.blockId, env));
  if (!request || request.id !== opts.requestId || request.blockId !== opts.blockId) {
    throw new Error("A waiter runs only for a move that was asked for with: rex-agents account move --self NAME. Nothing was changed.");
  }
  let then: string | undefined;
  if (request.thenFile) {
    try {
      then = readFileSync(request.thenFile, "utf8");
    } catch {
      then = undefined;
    }
    // What the agent wrote is read once and not kept.
    try {
      rmSync(request.thenFile);
    } catch {
      // Gone already.
    }
  }
  const status = (state: string, more: Record<string, unknown> = {}) => {
    try {
      writeMoveStatus(request.blockId, { id: request.id, state, account: request.account, ...more }, env);
    } catch {
      // Saying how it went never changes how it went.
    }
  };
  const fail = (state: string, why: string): never => {
    status(state, { why });
    forget(request, env);
    throw new Error(why);
  };
  const poll = opts.pollMs ?? 2000;
  let last = "";
  for (;;) {
    if (Date.now() > request.deadline) fail("gave_up", "The pane did not come to rest in time, so nothing was moved.");
    let outcome: (MoveResult & { told?: boolean; toldNote?: string }) | undefined;
    try {
      allowed(request.account, env);
      const peer = byBlock(rex, registry, request.blockId, env);
      if (!peer || peer.harness !== request.harness || !sameProgram(peer, request.pid, request.startedAt) || peer.transcript.sessionId !== request.conversation) {
        throw new Error("Another program or another conversation runs in that pane than the one this move was asked for. Nothing was moved.");
      }
      // Quiet once is the end of a step, not of a turn: it has to be quiet twice with nothing said in between.
      const calm = quiet(rex, registry, peer) === null ? `${peer.harnessPid}:${stamp(peer.transcript.path ?? "")}` : "";
      if (calm && calm === last) {
        outcome = await moveToAccount(rex, registry, {
          target: request.blockId,
          account: request.account,
          self: true,
          expect: { folder: request.folder, identity: request.identity },
          settleMs: opts.settleMs,
          bootTimeoutMs: opts.bootTimeoutMs,
          env,
        });
      }
      last = calm;
    } catch (err) {
      if (!(err instanceof NotNow)) fail("failed", err instanceof Error ? err.message : String(err));
      last = "";
    }
    if (outcome) {
      const moved = outcome;
      // The copy is where this conversation is now. It is not moved on or back by an agent for a while.
      if (moved.verified) {
        try {
          writeWhole(arrivedPath(moved.to.blockId, env), { at: Date.now(), from: moved.from.account ?? "another account" });
        } catch {
          // Without the note it could move once more. That is no reason to undo a move.
        }
      }
      if (then?.trim() && moved.verified && !moved.diverged) {
        try {
          const copy = byBlock(rex, registry, moved.to.blockId, env);
          if (!copy) throw new Error("the new tab can't be found");
          await tellPane(rex, registry, { blockId: moved.to.blockId, harness: moved.harness, pid: copy.harnessPid, startedAt: getProcessStartSignature(copy.harnessPid) }, then, env);
          moved.told = true;
        } catch (err) {
          moved.told = false;
          moved.toldNote = err instanceof Error ? err.message.split("\n")[0] : String(err);
        }
      } else if (then?.trim()) {
        moved.told = false;
        moved.toldNote = moved.diverged ? "something was said in the old tab after the copy was made" : "the copy could not be shown to hold the conversation";
      }
      status(!moved.verified ? "unverified" : moved.diverged ? "diverged" : "moved", { to: moved.to.blockId, told: moved.told ?? null, note: moved.toldNote ?? moved.oldPaneNote ?? null });
      forget(request, env);
      return moved;
    }
    await new Promise((done) => setTimeout(done, poll));
  }
}
