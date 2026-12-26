/**
 * Moves a running conversation to another account.
 *
 * A harness can't change who it is signed in as while it runs. So a move opens a new pane on the other account
 * that resumes a copy of the conversation, and touches nothing else until that pane is up. The conversation
 * it was copied from is never written by two programs, and stays as the way back.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { PermissionProfile } from "../adapters/types.js";
import type { RexClient } from "../rex/client.js";
import { clearMovedAway, getProcessStartSignature, getStateRoot, listActiveLeases, listPaneAliases, markMovedAway, movePaneAliases, normalizeAliasName, readAccountBinding, readMovedAway, registerPaneSession } from "../rex/state.js";
import { extractResumeUuidFromCommand } from "../adapters/claude.js";
import { findRolloutByThreadId } from "../adapters/codex.js";
import { stripTerminalControls } from "../security/redact.js";
import { ACCOUNT_HARNESSES, decideLaunch, foldersOf, processFolderEnv, readAccounts, recheckAccount, shellAccount, usualFolder } from "./accounts.js";
import { claudeConversationOf } from "./claude-note.js";
import { onlySuggested } from "./faint.js";
import { confirmPaste, readComposer } from "./paste.js";
import { detectPrivilegePosture } from "../security/policy.js";
import { ancestorsOf, runsUnder } from "./ancestry.js";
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
  /** The program and conversation the move was asked for. Another one in that pane stops it. */
  source?: { pid: number; startedAt: string | null; conversation: string };
  /** Asked once more right before anything is handed over. Throws when the move may not go on. */
  guard?: () => void;
  /** The words a program was started with. For tests. */
  wordsOf?: (pid: number) => string[] | null;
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
export class NotNow extends Error {
  /** A new tab had been opened and was closed again. For a waiter that is the end of its request. */
  opened = false;
}

export interface MoveResult {
  harness: string;
  from: { blockId: string; account: string | null; conversation: string };
  to: { blockId: string; account: string; conversation: string | null; leaseId: string; aliases: string[]; pid?: number; startedAt?: string | null };
  /** What became of the pane it moved from. */
  oldPane: "closed" | "left_open";
  /** Why the old pane was left open, when it was meant to be closed. */
  oldPaneNote?: string;
  /** Whether it could be shown that the new pane holds the conversation. Without that, nothing was handed over. */
  verified: boolean;
  /** Something was said in the pane it came from after the copy was made. The copy doesn't have it. */
  diverged?: boolean;
  /** A question of the harness that the move answered in the new tab, in words. */
  answered?: string;
}

/**
 * Claude asks, in the tab a copy opens in, whether a conversation that another account started may be copied to
 * the one signed in there: its history then goes to that account. First a choice of three, then "are you sure".
 *
 * The move is that question's yes. A person asked for this conversation on that account by name, or allowed
 * agents beforehand to take their work there. So the move answers it, and says that it did: only this question,
 * only in the tab the move itself opened, only when the question stands last on the screen, and only when the
 * account it names is the one signed in to the folder the move was asked for.
 */
export function copyQuestion(screen: string): { step: "copy" | "sure"; mail: string; at: number; want: number } | null {
  const lines = screen.split("\n").map((line) => line.replace(/\s+$/, "")).filter((line) => line.trim() !== "");
  const option = (line: string): { text: string; marked: boolean } => {
    const marked = /^\s*❯\s/.test(line);
    return { text: line.replace(/^\s*❯?\s*/, ""), marked };
  };
  const marked = (rows: { marked: boolean }[]): number => (rows.filter((row) => row.marked).length === 1 ? rows.findIndex((row) => row.marked) : -1);
  // What Claude shows last is the question. The same words further up are the conversation's own.
  const last = (is: (line: string) => boolean): number => {
    for (let at = lines.length - 1; at >= 0; at--) if (is(lines[at]!)) return at;
    return -1;
  };
  const first = last((line) => line.trim() === "This session belongs to another account");
  if (first >= 0 && lines.length - first === 7) {
    const mail = /^\s*Logged in as\s+(\S+@\S+)$/.exec(lines[first + 2]!)?.[1];
    const rows = lines.slice(first + 3, first + 6).map(option);
    const at = marked(rows);
    if (mail && /^\s*Started as\s/.test(lines[first + 1]!) && at >= 0 && rows[0]!.text === "Exit Claude Code" && rows[1]!.text === "Change login" &&
      rows[2]!.text === `Copy to ${mail} and continue` && /^\s*enter to confirm/.test(lines[first + 6]!)) return { step: "copy", mail, at, want: 2 };
  }
  const second = last((line) => /^\s*Copy this session to \S+@\S+\?$/.test(line));
  if (second >= 0) {
    const mail = /to (\S+@\S+)\?$/.exec(lines[second]!)![1]!;
    const rest = lines.slice(second + 1);
    const rows = rest.slice(-3, -1).map(option);
    const at = marked(rows);
    // Between the question and its two answers stands what it means, in a few lines.
    if (rest.length >= 3 && rest.length <= 7 && at >= 0 && rows[0]!.text === "Continue" && rows[1]!.text === "Go Back" && /^\s*enter to confirm/.test(rest.at(-1)!) &&
      rest.slice(0, -3).every((line) => !/^\s*❯/.test(line))) return { step: "sure", mail, at, want: 0 };
  }
  return null;
}

/**
 * The tools named in one word of Claude's list of banned tools. Names are parted by commas or spaces, and a rule
 * in brackets, as `Bash(git push *)`, can hold both: it stays whole.
 */
export function toolsIn(word: string): string[] {
  const tools: string[] = [];
  let depth = 0;
  let now = "";
  for (const sign of word) {
    if (sign === "(") depth++;
    if (sign === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (sign === "," || /\s/.test(sign))) {
      if (now) tools.push(now);
      now = "";
    } else {
      now += sign;
    }
  }
  if (now) tools.push(now);
  return tools;
}

/**
 * The tools a running Claude was started without, read from the words of its command. Where the words come
 * from `ps` (macOS has nothing better), a rule in brackets arrives in pieces: `Bash(git push *)` as `Bash(git`,
 * `push` and `*)`, and `Bash(rm -rf *)` with a piece that looks like an option. Pieces are put together again
 * until the bracket closes. A bracket that never closes takes nothing after it along.
 */
export function bannedIn(words: readonly string[]): string[] {
  const banned = new Set<string>();
  const open = (word: string, depth: number): number => {
    for (const sign of word) {
      if (sign === "(") depth++;
      else if (sign === ")") depth = Math.max(0, depth - 1);
    }
    return depth;
  };
  words.forEach((word, at) => {
    const flag = /^--disallowed-?tools(?:=(.*))?$/i.exec(word);
    if (!flag) return;
    const values: string[] = [];
    let depth = 0;
    let part = "";
    const take = (piece: string): void => {
      part = part ? `${part} ${piece}` : piece;
      depth = open(piece, depth);
      if (depth === 0) {
        values.push(part);
        part = "";
      }
    };
    if (flag[1] !== undefined) take(flag[1]);
    for (let i = at + 1; i < words.length; i++) {
      const next = words[i]!;
      if (depth > 0) {
        if (!words.slice(i).some((later) => later.includes(")"))) break;
        take(next);
      } else if (flag[1] !== undefined || next.startsWith("-")) {
        break;
      } else {
        take(next);
      }
    }
    if (part) values.push(part);
    for (const value of values) for (const one of toolsIn(value)) banned.add(one);
  });
  return [...banned];
}

/** Who is signed in to that Claude folder, as the folder's own note says it. */
function claudeMail(folder: string, usual: boolean): string | null {
  for (const file of usual ? [join(dirname(folder), ".claude.json"), join(folder, ".claude.json")] : [join(folder, ".claude.json")]) {
    try {
      const who = (JSON.parse(readFileSync(file, "utf8")) as { oauthAccount?: { emailAddress?: unknown } }).oauthAccount?.emailAddress;
      if (typeof who === "string" && who.trim()) return who.trim();
    } catch {
      // Looked for in the next place.
    }
  }
  return null;
}

/**
 * Answers Claude's copy question in a tab the move opened. Returns which step it answered, or `null` when what
 * is on the screen is not that question, names another account, or the choice could not be seen to be made.
 */
async function answerCopyQuestion(rex: RexClient, pane: { blockId: string; sessionId: string }, mail: string | null, done: Set<string>, pauseMs: number): Promise<"copy" | "sure" | null> {
  if (!rex.sendKey || !mail) return null;
  const read = () => copyQuestion(stripTerminalControls(rex.captureBlock(pane.blockId, { trim: true, maxChars: 6000 })));
  const asked = read();
  if (!asked || asked.mail.toLowerCase() !== mail.toLowerCase() || done.has(asked.step)) return null;
  for (let moves = Math.abs(asked.want - asked.at); moves > 0; moves--) {
    rex.sendKey(pane.sessionId, pane.blockId, asked.want > asked.at ? "down" : "up");
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  // Enter goes in only once the mark is seen on the answer that was meant.
  let now = read();
  for (let looks = 0; looks < 6 && !(now && now.step === asked.step && now.at === asked.want); looks++) {
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    now = read();
  }
  if (!now || now.step !== asked.step || now.at !== asked.want || now.mail !== asked.mail) return null;
  done.add(asked.step);
  rex.sendKey(pane.sessionId, pane.blockId, "enter");
  return asked.step;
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
      // A first line can be long: a pasted file, a picture.
      const buffer = Buffer.alloc(4 * 1024 * 1024);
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
  if (seen.hasUnsentDraft && !onlySuggested(rex, peer.blockId)) return "something is typed there and not sent";
  return null;
}

/** The words a program was started with, where the system shows them. */
function wordsOf(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (raw) return raw.split("\0").filter(Boolean);
  } catch {
    // Not a system that shows it this way.
  }
  const above = ancestorsOf(pid, 1);
  return above === null ? null : (spawnWords(pid) ?? null);
}

function spawnWords(pid: number): string[] | null {
  const seen = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  const line = (seen.stdout ?? "").trim();
  return seen.status === 0 && line ? line.split(/\s+/) : null;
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
  const block = named ?? (opts.target.trim().startsWith("block:") ? opts.target.trim() : undefined);
  const leaseId = opts.leaseId ?? (block ? listActiveLeases({ blockId: block }, env)[0]?.leaseId : undefined);
  const discovery = discoverAgents(rex, registry, {
    sessionId: "all",
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: false,
    pinnedLease: leaseId ? { blockId: block ?? opts.target, leaseId } : undefined,
    includeSelf: true,
    resolveScreenUuid: true,
    env,
  });
  const peer = resolveTargetPeer(discovery, registry, named && leaseId ? named : opts.target);
  if (opts.leaseId && ownLease(peer)?.leaseId !== opts.leaseId) throw new Error(`That pane is not under the lease ${opts.leaseId}. Nothing was changed.`);
  return peer;
}

/**
 * Whether the program in a pane reports another conversation than the one it is registered with. A conversation
 * can be changed inside a running harness: then the registration is the old one, and what the program tells the
 * terminal is the one on its screen. Claude reports the conversation it runs; Codex one it resumed, with the
 * word "resume" (the conversation a copy was forked from is named with "fork", and is not its own).
 */
function reportsAnother(rex: RexClient, peer: DiscoveredAgentPane, conversation: string, env: NodeJS.ProcessEnv): boolean {
  // Claude's own note for the program says it first, where there is one.
  const noted = peer.harness === "claude" ? claudeConversationOf(peer.harnessPid, foldersOf("claude", env)) : null;
  if (noted) return noted !== conversation;
  const told = rex.getBlockResumeRecords(peer.blockId)
    .filter((one) => !one.owner?.pid || one.owner.pid === peer.harnessPid)
    .map((one) => {
      if (peer.harness === "claude") return extractResumeUuidFromCommand(one.command) ?? null;
      const words = one.command ?? [];
      // The conversation's id is the first one after the word, whatever options stand between.
      const at = words.indexOf("resume");
      return at < 0 ? null : (words.slice(at + 1).find((word) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(word)) ?? null);
    })
    .filter((one): one is string => Boolean(one));
  return told.some((one) => one !== conversation);
}

/** How a pane's conversation is known. What a screen shows is not among them: a screen can show any id. */
const KNOWN_BY = new Set(["session_registry", "claude_session_note", "osc7577_resume_uuid", "resume_argv_uuid", "open_fd_rollout"]);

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
  // By its sign-in too: a name can be given to another sign-in, or another name to this one, while a pane runs.
  const bound = readAccountBinding(peer.blockId, env);
  if (bound.state === "found" && bound.binding.pid === peer.harnessPid && bound.binding.identity && bound.binding.identity === launch.identity) {
    stop(`That pane already runs on the sign-in that "${account}" is, so a move would only read it all again.`);
  }

  const transcript = peer.transcript;
  if (transcript.status !== "ready" || transcript.confidence !== "exact" || !transcript.sessionId || !transcript.path) {
    stop(
      transcript.evidence === "unmapped_fresh_or_closed_fd"
        ? `Which conversation runs in that pane can't be told from outside it: nothing has been said there yet, or Codex started it without one and shows no other program what it runs. ` +
          `Codex does tell the commands it starts itself. In that tab, type: !rex-agents account move --self ${account} (for that, "${account}" has to be an account that takes over). ` +
          `Or start the conversation again with codex resume and its id, and move that.`
        : transcript.status === "pending_first_turn"
          ? `Nothing has been said in that pane yet, so there is nothing to copy. Say something there first, or start a new one: rex-agents spawn ${harness} --account ${account}.`
          : "Which conversation runs in that pane can't be told for certain.",
    );
  }
  if (!KNOWN_BY.has(transcript.evidence)) {
    stop("Which conversation runs in that pane is known only from what its screen shows, and a screen can show another conversation's id.");
  }
  const conversation = transcript.sessionId!;
  const file = transcript.path!;
  if (reportsAnother(rex, peer, conversation, env)) {
    stop("That pane was started with one conversation and reports another now, so it can't be told for certain which one runs there.");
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
  const there = decideLaunch(harness, { account, how: "pane", cwd: cwd! }, env);
  if (there.kind === "refused") stop(there.reason.split("\n")[0]!.replace(/ ?Nothing was started\.?/, "").trim());
  const reach = allowCrossRepo || (peer.withinCallerRepo && live !== null && real(live) === real(cwd!));
  return { harness, launch, before, conversation, file, cwd: cwd!, lease, reach };
}

/** The copy that Codex made of a conversation: Codex writes it down at once, with what it was copied from. */
function codexCopy(hub: string, conversation: string, since: number): { id: string; path: string } | null | "many" {
  const days = [new Date(since - 86_400_000), new Date(since), new Date(since + 86_400_000)].map((day) =>
    join(hub, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")));
  const found: { id: string; path: string }[] = [];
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
        const at = statSync(path);
        // Changed before this move began: certainly not its copy, and not worth reading.
        if (at.mtimeMs < since - 250) continue;
        const fd = openSync(path, "r");
        let first: string;
        try {
          const buffer = Buffer.alloc(4 * 1024 * 1024);
          first = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").split("\n", 1)[0] ?? "";
        } finally {
          closeSync(fd);
        }
        const meta = (JSON.parse(first) as { payload?: { id?: unknown; forked_from_id?: unknown; timestamp?: unknown } }).payload;
        if (!meta || meta.forked_from_id !== conversation || typeof meta.id !== "string" || meta.id === conversation) continue;
        // Begun after this move began. An older copy of the same conversation that somebody just wrote to is
        // not this one: what counts is when it was made, by its own word or by the file's.
        const said = typeof meta.timestamp === "string" ? Date.parse(meta.timestamp) : Number.NaN;
        const made = Number.isFinite(said) ? said : at.birthtimeMs > 0 ? Math.min(at.birthtimeMs, at.mtimeMs) : at.mtimeMs;
        // Not a moment before, either: a copy that an earlier try of this move left behind is not this try's.
        if (made < since - 250) continue;
        found.push({ id: meta.id, path });
      } catch {
        // Not a conversation's file, or one that is being written.
      }
    }
  }
  // Two copies of one conversation begun in the same moments, as by two moves at once: which is whose can't be told.
  return found.length === 1 ? found[0]! : found.length === 0 ? null : "many";
}

/**
 * What shows that the new pane runs a copy of that conversation, and not something else that happens to be up.
 * Returns the copy's own id, or `null` when nothing shows it.
 */
function theCopy(rex: RexClient, harness: string, pane: { blockId: string; pid: number }, conversation: string, asked: string | undefined, hub: string, since: number, env: NodeJS.ProcessEnv = process.env): { id: string; path?: string } | null | "many" {
  if (harness === "claude") {
    // Claude's own note for the program in the new tab says which conversation it runs, where the terminal's
    // record says nothing.
    if (asked && asked !== conversation && claudeConversationOf(pane.pid, foldersOf("claude", env)) === asked) return { id: asked };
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
  if (opts.source && (!sameProgram(peer, opts.source.pid, opts.source.startedAt) || peer.transcript.sessionId !== opts.source.conversation)) {
    throw new Error("Another program or another conversation runs in that pane than the one this move was asked for. Nothing was changed.");
  }
  const { harness, launch, before, conversation, file, cwd, lease, reach } = check(rex, peer, opts.account, env, Boolean(opts.self || opts.allowCrossRepo), opts.expect);
  const busy = quiet(rex, registry, peer);
  if (busy) throw new NotNow(`That pane can't be moved now: ${busy}. Move it when it waits for a prompt with nothing typed. Nothing was changed.`);
  // A conversation that already continues in another tab is moved from there, not once more from here.
  const already = readMovedAway(peer.blockId, env);
  if (already) {
    if (byBlock(rex, registry, already.blockId, env)) {
      throw new Error(`That pane's conversation already continues in ${already.blockId} on "${already.account}". Move that one, or close it first. Nothing was changed.`);
    }
    // That tab is gone. This pane is the conversation's only place again, and may be moved again.
    clearMovedAway(peer.blockId, env);
  }
  // One move of a conversation at a time: two copies begun in the same moments can't be told apart.
  const release = claim(conversation, env);
  try {
    return await moveClaimed();
  } finally {
    release();
  }

  async function moveClaimed(): Promise<MoveResult> {
  const seenAt = stamp(file);
  const since = Date.now();

  // 2. The new pane, on the other account, as a copy of the conversation. Only a pane that rex-agents started,
  // and that still runs what it started, passes its permissions on. Anything else gets the usual ones.
  // A pane that can be seen to run read-only gets a read-only copy, whoever started it and however old its lease.
  // Its report to the terminal can leave that out, so the words it was started with are asked too.
  const started = (opts.wordsOf ?? wordsOf)(peer.harnessPid);
  // Codex can be told with a setting on its command line: -c 'sandbox_mode="read-only"'.
  const bySetting = (started ?? []).some((word, at) => (started![at - 1] === "-c" || started![at - 1] === "--config") && /^sandbox_mode\s*=\s*["']?read-only/.test(word));
  const readOnly = peer.privilege === "read-only" || detectPrivilegePosture(started) === "read-only" || bySetting;
  const profile: PermissionProfile = readOnly ? "read-only" : (lease?.permissionProfile ?? "default");
  // A Claude that was started without some of its tools keeps that on the other account: without the right to
  // start subagents, and without whatever else its person took away.
  const banned = new Set(bannedIn(started ?? []));
  const noSubagents = harness === "claude" && banned.has("Agent") && banned.has("Task");
  const alsoBanned = harness === "claude" ? [...banned].filter((tool) => !noSubagents || (tool !== "Agent" && tool !== "Task")) : [];
  const opened = await openPeerPaneInRex(rex, registry, {
    harness,
    cwd,
    account: opts.account,
    forkOf: conversation,
    // The old tab stays, so the new one says which account it is on: two tabs of one name can't be told apart.
    placement: { kind: "window", name: `${peer.windowLabel || peer.displayName} (${opts.account})`, sessionId: peer.sessionId },
    permissionProfile: profile,
    ...(noSubagents ? { subagentPolicy: "forbid" as const } : {}),
    ...(alsoBanned.length > 0 ? { disallowedTools: alsoBanned } : {}),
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
      const typed = registry.get(harness)!.classifyScreen(rex.captureBlock(opened.blockId, { trim: true, maxChars: 4000 }), rex.getBlockModes?.(opened.blockId)).hasUnsentDraft && !onlySuggested(rex, opened.blockId);
      if (typed) {
        stays = true;
        left = ` Something is typed in the new tab ${opened.blockId} and not sent, so it was left open. Close it yourself.`;
      } else {
        // A tab that came up may have been given work since. One that never came up, as at a question on its way
        // up, has nothing to lose.
        // Somebody may have typed into a tab before it was seen to be ready: one that is at work stays, whatever
        // else is known about it.
        const atWork = byBlock(rex, registry, opened.blockId, env)?.state === "working";
        const closed = atWork
          ? { closedBlocks: [] as string[], alreadyClosedBlocks: [] as string[], skipped: [{ blockId: opened.blockId, reason: "it is at work" }] }
          : await closeLeasedPanes(rex, { blockIds: [opened.blockId], includeNeedsHuman: true, skipIfBusy: cameUp, registry, env });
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
    if (!later || stays) throw new Error(said);
    const again = new NotNow(said);
    again.opened = true;
    throw again;
  };
  let spawned;
  let answered: string | undefined;
  const steps = new Set<string>();
  const mail = harness === "claude" ? claudeMail(launch.folder, launch.home === null) : null;
  try {
    spawned = await waitForOpenedPeerPane(rex, registry, opened, {
      harness,
      account: opts.account,
      bootTimeoutMs: opts.bootTimeoutMs,
      env,
      answer: harness !== "claude" ? undefined : async () => {
        const step = await answerCopyQuestion(rex, { blockId: opened.blockId, sessionId: opened.lease.sessionId }, mail, steps, opts.settleMs !== undefined && opts.settleMs < 500 ? 20 : 250);
        if (step) answered = `Claude asked whether this conversation, started on another account, may be copied to ${mail}: its history goes to that account. The move answered yes.`;
        return step !== null;
      },
    });
  } catch (err) {
    const screen = (err as { screen?: unknown }).screen;
    const shown = typeof screen === "string" ? screen.split("\n").map((line) => line.trim()).filter(Boolean).slice(-8).map((line) => line.slice(0, 110)) : [];
    // What the start says about leaving the pane open is about a start by hand. Here it is closed again.
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.replace(/ Leaving pane open.*$/, "").replace(/ To close this lease.*$/, "").replace(/:$/, ".");
    return undo(`The conversation could not be opened on "${opts.account}": ${first}${shown.length > 0 ? `\nIt stopped at this, which the move has no answer to:\n${shown.map((line) => `    ${line}`).join("\n")}\n` : ""}`, false, false);
  }
  const result: MoveResult = {
    harness,
    from: { blockId: peer.blockId, account: before, conversation },
    to: { blockId: opened.blockId, account: opts.account, conversation: null, leaseId: spawned.lease.leaseId, aliases: [] },
    oldPane: "left_open",
    verified: true,
    ...(answered ? { answered } : {}),
  };
  const moved: string[] = [];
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
    // Codex writes its copy down as it starts. On a slow start that is a moment later: looked for a few times.
    let shown = theCopy(rex, harness, { blockId: opened.blockId, pid: copy.harnessPid }, conversation, opened.plan.sessionUuid, usualFolder(harness, env), since, env);
    for (let tries = 0; shown === null && harness === "codex" && tries < (opts.settleMs !== undefined && opts.settleMs < 500 ? 2 : 12); tries++) {
      await new Promise((done) => setTimeout(done, opts.settleMs !== undefined && opts.settleMs < 500 ? 50 : 500));
      shown = theCopy(rex, harness, { blockId: opened.blockId, pid: copy.harnessPid }, conversation, opened.plan.sessionUuid, usualFolder(harness, env), since, env);
    }
    if (shown && shown !== "many" && harness === "codex") {
      // One copy now may be another move's, whose own copy is written a moment later. Looked at once more, and
      // the program in the new tab has to be the one that was started, still.
      await new Promise((done) => setTimeout(done, opts.settleMs !== undefined && opts.settleMs < 500 ? 60 : 700));
      const second = theCopy(rex, harness, { blockId: opened.blockId, pid: copy.harnessPid }, conversation, opened.plan.sessionUuid, usualFolder(harness, env), since, env);
      const still = byBlock(rex, registry, opened.blockId, env);
      if (!still || !sameProgram(still, spawned.lease.spawnedPid, spawned.lease.spawnedStartSig)) {
        return await undo("The program in the new tab left while its copy was being looked for.");
      }
      if (second === "many" || second === null || second.id !== shown.id) shown = second === null ? null : "many";
    }
    if (!shown || shown === "many") {
      // It is up, and nothing shows that it holds the conversation. Then nothing is handed over to it: the pane
      // it came from keeps its names and stays open, and a person looks.
      result.verified = false;
      result.oldPaneNote = shown === "many"
        ? `Two copies of that conversation were begun in the same moments, as by two moves at once, and it can't be told which one the new tab holds. Nothing was handed over to it. Look at ${opened.blockId}: keep it or close it.`
        : `The new tab is up, but nothing shows that it holds the conversation, so nothing was handed over to it. Look at ${opened.blockId}: keep it or close it.`;
      return result;
    }
    // The copy is there. The program in the new tab may run something else by now, and says so itself.
    const holder = byBlock(rex, registry, opened.blockId, env);
    // By its own report, or by what is known of it for certain, as the file Codex has open.
    const known = holder && KNOWN_BY.has(holder.transcript.evidence) ? holder.transcript.sessionId : undefined;
    if (!holder || !sameProgram(holder, spawned.lease.spawnedPid, spawned.lease.spawnedStartSig) || reportsAnother(rex, holder, shown.id, env) || (known && known !== shown.id)) {
      result.verified = false;
      result.oldPaneNote = `The new tab is up, but it runs another conversation than the copy by now, so nothing was handed over to it. Look at ${opened.blockId}: keep it or close it.`;
      return result;
    }
    result.to.conversation = shown.id;
    result.to.pid = copy.harnessPid;
    result.to.startedAt = getProcessStartSignature(copy.harnessPid);
    // From here on, what is read for the new pane is the copy's own conversation, never the one it came from.
    if (shown.path) registerPaneSession({ blockId: opened.blockId, pid: copy.harnessPid, harness, sessionId: shown.id, transcriptPath: shown.path, cwd }, env);
    // 4. The pane it came from, once more: what was copied must still be all of it.
    const again = byBlock(rex, registry, peer.blockId, env);
    if (!again) return await undo("The pane it was moving from can't be found any more.");
    const changed =
      again.harnessPid !== peer.harnessPid || again.transcript.sessionId !== conversation || reportsAnother(rex, again, conversation, env)
        ? "another program or conversation runs there now"
        : stamp(file) !== seenAt
          ? "something was said there while the copy was opening"
          : quiet(rex, registry, again);
    if (changed) return await undo(`The pane it was moving from changed meanwhile: ${changed}. The copy would not have all of it.`, true);

    // 5. Only now its names go to the new pane, in one write: all of them or none. Looking for the copy took a
    // while, so who is signed in there is asked once more, and whether another command moved this pane meanwhile.
    const atLast = decideLaunch(harness, { account: opts.account, how: "pane", cwd }, env);
    if (atLast.kind !== "proven" || !atLast.launch.checked || atLast.launch.identity !== launch.identity || real(atLast.launch.folder) !== real(launch.folder)) {
      return await undo(`The sign-in or the settings of "${opts.account}" changed while the copy was opening.`);
    }
    const elsewhere = readMovedAway(peer.blockId, env);
    if (elsewhere && elsewhere.blockId !== opened.blockId) {
      return await undo(`Another command moved that conversation to ${elsewhere.blockId} on "${elsewhere.account}" meanwhile.`);
    }
    opts.guard?.();
    moved.push(...(await movePaneAliases({ fromBlockId: peer.blockId, toBlockId: opened.blockId, serverInstanceId: opened.serverInstanceId, harness }, env)));
  } catch (err) {
    if (err instanceof NotNow || (err instanceof Error && err.message.includes("was not touched"))) throw err;
    return undo(`The move stopped before anything was handed over: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  result.to.aliases = moved;
  // The pane it came from keeps its title. Its names are the conversation's, and are not found by that title again.
  try {
    markMovedAway(peer.blockId, { blockId: opened.blockId, account: opts.account, aliases: moved }, env);
  } catch {
    // The names are with the new tab either way.
  }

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
}

/** Holds a conversation for one move. Another move of it meanwhile is told to wait. Returns what lets it go. */
function claim(conversation: string, env: NodeJS.ProcessEnv): () => void {
  const path = join(movesDir(env), `claim-${conversation.replace(/[^0-9a-zA-Z-]/g, "")}.json`);
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: getProcessStartSignature(process.pid), at: Date.now() }), { mode: 0o600, flag: "wx" });
      return () => rmSync(path, { force: true });
    } catch {
      const held = readWhole<{ pid: number; startedAt: string | null; at: number }>(path);
      // Held by a command that still runs, for no longer than a move can take.
      if (held && running({ pid: held.pid, startedAt: held.startedAt }) && Date.now() - held.at < 180_000) {
        throw new NotNow("Another move of that conversation is under way. Nothing was changed.");
      }
      rmSync(path, { force: true });
    }
  }
  throw new NotNow("Another move of that conversation is under way. Nothing was changed.");
}

/**
 * Types a prompt into the new tab as a person would. Only into the very program that was shown to hold the copy,
 * while it waits for a prompt with nothing typed, on the sign-in it was started with; and Enter is pressed only
 * when all of the text is seen there and the same program still waits.
 */
export async function tellPane(
  rex: RexClient,
  registry: AdapterRegistry,
  pane: { blockId: string; harness: string; pid: number; startedAt?: string | null; conversation?: string | null },
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  guard?: () => void,
): Promise<void> {
  const adapter = registry.get(pane.harness)!;
  const limit = Math.min(262_144, Math.max(6000, text.length * 2 + 4096));
  const capture = () => rex.captureBlock(pane.blockId, { trim: true, maxChars: limit });
  let judged = "";
  const look = (pasted: boolean): DiscoveredAgentPane => {
    const now = byBlock(rex, registry, pane.blockId, env);
    // Looked at after everything else was asked, and it is this very screen the text is then compared with.
    const screen = capture();
    judged = screen;
    if (now && !pasted && !now.isReadyToReceive) throw new Error("the new tab does not wait for a prompt");
    if (!now || !sameProgram(now, pane.pid, pane.startedAt)) throw new Error("another program runs in the new tab now");
    if (pane.conversation && now.transcript.sessionId && now.transcript.sessionId !== pane.conversation) throw new Error("another conversation runs in the new tab now");
    if (now.activeChildTasks.length > 0 || !now.isForegroundItself) throw new Error("the new tab runs something of its own");
    const bound = readAccountBinding(pane.blockId, env);
    if (bound.state !== "found" || (bound.binding.pid && bound.binding.pid !== pane.pid)) throw new Error("the record of the account the new tab was started on is gone or is another program's");
    recheckAccount(pane.harness, bound.binding, env);
    if (now.state === "working" || now.state === "blocked" || now.blockedKind) throw new Error("the new tab is busy or waits at a question");
    const modes = rex.getBlockModes?.(pane.blockId);
    const paste = modes?.modes?.find((one) => one.number === 2004 || one.name === "bracketed_paste");
    if ((paste?.set ?? paste?.enabled) === false) throw new Error("the new tab takes no pasted text");
    // What was pasted is input: words in it that read like a question on the screen are not one.
    const ui = pasted ? (adapter.readComposer?.(screen) ?? readComposer(screen, pane.harness)).outside : screen;
    const seen = adapter.classifyScreen(ui, modes);
    if (seen.state === "dialog_blocked" || seen.state === "working" || (!pasted && seen.state !== "ready")) throw new Error("the new tab does not wait for a prompt");
    if (!pasted && seen.hasUnsentDraft && !onlySuggested(rex, pane.blockId)) throw new Error("something is typed in the new tab already");
    if (reportsAnother(rex, now, pane.conversation ?? now.transcript.sessionId ?? "", env)) throw new Error("another conversation runs in the new tab now");
    guard?.();
    return now;
  };
  const target = look(false);
  const before = judged;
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
  /** After this moment no move is begun any more. */
  deadline: number;
  queuedAt: number;
  /** The last thing that was said to the agent when it asked. Something said after that calls the move off. */
  lastSaid?: string;
  /** Whether there is something to tell the new tab. Where it is kept follows from the request's id alone. */
  then?: boolean;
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
const thenPath = (blockId: string, id: string, env: NodeJS.ProcessEnv) => join(movesDir(env), `${safe(blockId)}.${id.replace(/[^0-9a-f]/g, "")}.then.txt`);

/** A request as this version writes it. Anything else under that name is not a request. */
function readRequest(blockId: string, env: NodeJS.ProcessEnv): MoveRequest | null {
  const r = readWhole<Partial<MoveRequest>>(requestPath(blockId, env));
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length < 4096;
  if (!r || !text(r.id) || !/^[0-9a-f]{16}$/.test(r.id) || r.blockId !== blockId || !text(r.account) || !text(r.harness) || !text(r.conversation) || !text(r.folder)) return null;
  if (!Number.isInteger(r.pid) || !Number.isFinite(r.deadline) || !Number.isFinite(r.queuedAt)) return null;
  return r as MoveRequest;
}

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

/**
 * What became of this pane's last move of its own. While its waiter runs, what the waiter last said stands. A
 * waiter that is gone while waiting moved nothing; one that is gone in the middle of a move left it half done.
 */
export function readMoveStatus(blockId: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  const status = readWhole<Record<string, unknown>>(statusPath(blockId, env));
  if (status?.state !== "waiting" && status?.state !== "moving") return status;
  const request = readRequest(blockId, env);
  if (request && request.id === status.id && (running(request.waiter) || (!request.waiter && Date.now() - request.queuedAt < SETTING_UP_MS))) return status;
  return status.state === "waiting"
    ? { ...status, state: "failed", why: "The waiter that was to move it is gone, so nothing was moved. Ask for the move again." }
    : { ...status, state: "interrupted", why: "The waiter stopped in the middle of the move. Look at the tabs: a new one may be open, and names may have gone to it." };
}

/** How long a request may be without its waiter while that is being started. */
const SETTING_UP_MS = 15_000;

function forget(request: MoveRequest, env: NodeJS.ProcessEnv): void {
  try {
    rmSync(thenPath(request.blockId, request.id, env), { force: true });
    // Only this very request: a later one may stand there by now.
    if (readRequest(request.blockId, env)?.id === request.id) rmSync(requestPath(request.blockId, env));
  } catch {
    // Gone already.
  }
}

/**
 * The last thing that was said to the agent in a pane, as a mark to compare later. What the agent itself says
 * and does after that does not change it; a person's next word, or another agent's question, does.
 */
function lastSaid(registry: AdapterRegistry, peer: DiscoveredAgentPane): string {
  try {
    // What a person types to the shell from inside the harness, and what the shell printed, is written down as
    // theirs too. It is not said to the agent, and the command that asks for the move is itself one of these.
    const toShell = /^\s*<(bash-input|bash-stdout|bash-stderr|local-command-[a-z]+|user_shell_command)>/;
    const turns = registry.get(peer.harness)!.readTranscript(peer.transcript, { maxTurns: 40 }).turns.filter((turn) => turn.role === "user" && !toShell.test(turn.text));
    const last = turns.at(-1);
    return last ? `${last.timestamp ?? ""}|${last.text.length}|${last.text.slice(0, 200)}` : "";
  } catch {
    return "";
  }
}

/** The id a Codex conversation's file gives itself in its first line. */
function rolloutId(path: string): string | null {
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(65_536);
      const first = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").split("\n")[0]!;
      const meta = JSON.parse(first) as { type?: string; payload?: { id?: unknown } };
      return meta.type === "session_meta" && typeof meta.payload?.id === "string" ? meta.payload.id : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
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
  opts: { account: string; then?: string; waitSeconds?: number; cli: string; ownPane?: (pid: number) => boolean | null; env?: NodeJS.ProcessEnv },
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
  // Everything that does not depend on the pane being quiet is checked now, so a move that can never happen is
  // refused in words here and not an hour later in a file.
  let peer = find(rex, registry, { target: blockId, account: opts.account, self: true }, env);
  if (peer.lease?.ephemeral) {
    throw new Error("This pane is closed by whoever started it as soon as it has answered, so there would be nothing left to move. Say in your answer that the account is running out, and what is left to do. Nothing was changed.");
  }
  // "Its own" is the pane this very command runs in: started from the agent there, not merely told its name.
  if ((opts.ownPane ?? runsUnder)(peer.harnessPid) !== true) {
    throw new Error("--self moves the conversation of the pane this command runs in, and this command was not started from the agent in that pane. Nothing was changed.");
  }
  // Codex shows no other program which conversation runs in a pane it started without one. It does tell the
  // commands it starts itself, and this command is one of those: that is what the lines above made sure of.
  if (peer.harness === "codex" && !(peer.transcript.confidence === "exact" && peer.transcript.sessionId)) {
    const told = env.CODEX_THREAD_ID?.trim() ?? "";
    const path = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(told) ? findRolloutByThreadId(told, env) : undefined;
    // The file has to say itself that it is that conversation.
    if (path && rolloutId(path) === told) {
      registerPaneSession({ blockId, pid: peer.harnessPid, harness: "codex", sessionId: told, transcriptPath: path, cwd: conversationCwd(path) ?? peer.cwd }, env);
      peer = find(rex, registry, { target: blockId, account: opts.account, self: true }, env);
    }
  }
  // Asked before anything else about the conversation: one that was just moved here may not have said anything
  // on this account yet, and "nothing to copy" would be the wrong answer to give.
  const arrived = readWhole<{ at: number; from: string; conversation?: string }>(arrivedPath(blockId, env));
  if (arrived && Date.now() - arrived.at < ONE_HOP_MS && (!arrived.conversation || !peer.transcript.sessionId || arrived.conversation === peer.transcript.sessionId)) {
    throw new Error(
      `This conversation was moved here ${Math.max(1, Math.round((Date.now() - arrived.at) / 60000))} minutes ago, from "${arrived.from}". ` +
        `It is not moved on or back on its own: tell the user that this account is running out too. Nothing was changed.`,
    );
  }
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
    queuedAt: Date.now(),
    lastSaid: lastSaid(registry, peer),
    ...(opts.then?.trim() ? { then: true } : {}),
  };
  // One move of a pane at a time. A request whose waiter runs, or is being started at this moment, stands. One
  // whose waiter is gone is nobody's any more. Looking, clearing away and writing are one step: two calls at
  // the same moment would each see nothing, and the second would clear away what the first just wrote.
  const path = requestPath(blockId, env);
  const dir = movesDir(env);
  oneAtATime(blockId, env, () => {
    const before = readRequest(blockId, env);
    if (before && (running(before.waiter) || (!before.waiter && Date.now() - before.queuedAt < SETTING_UP_MS))) {
      throw new Error(`A move of this pane to "${before.account}" is already waiting. How it goes: rex-agents account move --status. Nothing was changed.`);
    }
    try {
      // What an abandoned request left behind, with what it was to tell.
      for (const name of readdirSync(dir)) if (name.startsWith(`${safe(blockId)}.`) && (name.endsWith(".then.txt") || name.endsWith(".request.json"))) rmSync(join(dir, name), { force: true });
    } catch {
      // Nothing there.
    }
    try {
      writeFileSync(path, JSON.stringify(request), { mode: 0o600, flag: "wx" });
    } catch {
      throw new Error(SAME_MOMENT);
    }
  });
  try {
    // As it is to be typed: one kind of line end, and nothing after the last word. A file ends in a line break,
    // and a text with one more line than the input box shows is a text that can't be seen to be all there.
    if (request.then) writeFileSync(thenPath(blockId, request.id, env), opts.then!.replace(/\r\n?/g, "\n").trim(), { mode: 0o600, flag: "wx" });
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
    // The waiter begins only once this says that it is the one. Written only while the request is still this one.
    if (readRequest(blockId, env)?.id !== request.id) throw new Error("Another move of this pane was asked for meanwhile.");
    request.waiter = { pid: child.pid, startedAt: getProcessStartSignature(child.pid) };
    writeWhole(path, request);
    writeMoveStatus(blockId, { id: request.id, state: "waiting", account: opts.account }, env);
  } catch (err) {
    forget(request, env);
    throw new Error(`${err instanceof Error ? err.message : String(err)} Nothing was moved.`);
  }
  return { id: request.id, blockId, account: opts.account, status: statusPath(blockId, env), waitSeconds };
}

const SAME_MOMENT = "A move of this pane was asked for at this very moment. How it goes: rex-agents account move --status. Nothing was changed.";

/**
 * One caller at a time looks at a pane's request and writes its own. The lock is a folder, because making one
 * either happens or doesn't. It is held for a few file reads and writes; one that is older than half a minute was
 * left by a call that died in the middle.
 */
function oneAtATime(blockId: string, env: NodeJS.ProcessEnv, work: () => void): void {
  const lock = join(movesDir(env), `${safe(blockId)}.queueing`);
  const until = Date.now() + 3000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let age: number;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > 30_000) {
        try {
          rmdirSync(lock);
        } catch {
          // Somebody else took it away.
        }
        continue;
      }
      if (Date.now() > until) throw new Error(SAME_MOMENT);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    work();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Gone already.
    }
  }
}

/** Whether that pane has a request with that id waiting. A waiter for anything else is refused before Rex is asked for. */
export function isMoveRequest(blockId: string, requestId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return readRequest(blockId, env)?.id === requestId;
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
  opts: { blockId: string; requestId: string; claim?: boolean; pollMs?: number; settleMs?: number; bootTimeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<MoveResult & { told?: boolean; toldNote?: string }> {
  const env = opts.env ?? process.env;
  const refuse = (): never => {
    throw new Error("A waiter runs only for a move that was asked for with: rex-agents account move --self NAME. Nothing was changed.");
  };
  let request = readRequest(opts.blockId, env);
  if (!request || request.id !== opts.requestId) refuse();
  if (opts.claim) {
    // Only the waiter that was started for this request acts on it. Its number is written a moment after it starts.
    for (let tries = 0; tries < 50 && request && !request.waiter; tries++) {
      await new Promise((done) => setTimeout(done, 100));
      request = readRequest(opts.blockId, env);
    }
    if (!request || request.id !== opts.requestId || request.waiter?.pid !== process.pid) refuse();
  }
  const mine = request!;
  const status = (state: string, more: Record<string, unknown> = {}) => {
    try {
      writeMoveStatus(mine.blockId, { id: mine.id, state, account: mine.account, ...more }, env);
    } catch {
      // Saying how it went never changes how it went.
    }
  };
  const fail = (state: string, why: string): never => {
    status(state, { why });
    forget(mine, env);
    throw new Error(why);
  };
  // Asked before anything of the request is read: a request for an account the person did not allow is nothing.
  try {
    allowed(mine.account, env);
  } catch (err) {
    fail("failed", err instanceof Error ? err.message : String(err));
  }
  let then: string | undefined;
  if (mine.then) {
    // Read once, from the place that follows from the request's own id, and not kept.
    const path = thenPath(mine.blockId, mine.id, env);
    try {
      then = readFileSync(path, "utf8");
    } catch {
      then = undefined;
    }
    rmSync(path, { force: true });
  }
  const source = { pid: mine.pid, startedAt: mine.startedAt, conversation: mine.conversation };
  const poll = opts.pollMs ?? 2000;
  let last = "";
  for (;;) {
    // No move is begun after the time is up. One that was begun in time is finished.
    if (Date.now() > mine.deadline) fail("gave_up", "The pane did not come to rest in time, so nothing was moved.");
    let outcome: (MoveResult & { told?: boolean; toldNote?: string }) | undefined;
    try {
      allowed(mine.account, env);
      const peer = byBlock(rex, registry, mine.blockId, env);
      if (!peer || peer.harness !== mine.harness || !sameProgram(peer, mine.pid, mine.startedAt) || peer.transcript.sessionId !== mine.conversation) {
        throw new Error("Another program or another conversation runs in that pane than the one this move was asked for. Nothing was moved.");
      }
      // Quiet once is the end of a step, not of a turn: it has to be quiet twice with nothing said in between.
      const calm = quiet(rex, registry, peer) === null ? `${peer.harnessPid}:${stamp(peer.transcript.path ?? "")}` : "";
      // Something was said to the agent after it asked: what it wrote to go on with is older than that, and the
      // person may have said not to go on at all.
      if (mine.lastSaid !== undefined && lastSaid(registry, peer) !== mine.lastSaid) {
        throw new Error("Something was said in that pane after the move was asked for, so the move was called off. Ask for it again if it is still wanted. Nothing was moved.");
      }
      if (calm && calm === last) {
        status("moving");
        outcome = await moveToAccount(rex, registry, {
          target: mine.blockId,
          account: mine.account,
          self: true,
          expect: { folder: mine.folder, identity: mine.identity },
          source,
          // The person may take the word back while the new tab comes up. Asked again before anything is handed over.
          guard: () => allowed(mine.account, env),
          settleMs: opts.settleMs,
          bootTimeoutMs: opts.bootTimeoutMs,
          env,
        });
      }
      last = calm;
    } catch (err) {
      if (!(err instanceof NotNow)) fail("failed", err instanceof Error ? err.message : String(err));
      // The pane changed while the copy was opening: somebody said something there. What the agent wrote to go
      // on with was written before that, so this request ends here. The agent there can ask again.
      if ((err as NotNow).opened) fail("failed", `${(err as NotNow).message} The move was called off: ask for it again if it is still wanted.`);
      status("waiting");
      last = "";
    }
    if (outcome) {
      const moved = outcome;
      // The copy is where this conversation is now. It is not moved on or back by an agent for a while.
      if (moved.verified) {
        try {
          writeWhole(arrivedPath(moved.to.blockId, env), { at: Date.now(), from: moved.from.account ?? "another account", conversation: moved.to.conversation ?? undefined });
        } catch {
          // Without the note it could move once more. That is no reason to undo a move.
        }
      }
      if (then?.trim() && moved.verified && !moved.diverged && moved.to.pid) {
        try {
          allowed(mine.account, env);
          // Typed into the very program that was shown to hold the copy, and into no other that runs there by now.
          // The person's word is asked once more before the text is pasted, and once more before Enter.
          await tellPane(rex, registry, { blockId: moved.to.blockId, harness: moved.harness, pid: moved.to.pid, startedAt: moved.to.startedAt, conversation: moved.to.conversation }, then, env, () => allowed(mine.account, env));
          moved.told = true;
        } catch (err) {
          moved.told = false;
          moved.toldNote = err instanceof Error ? err.message.split("\n")[0] : String(err);
          try {
            const kept = join(movesDir(env), `${safe(mine.blockId)}.${mine.id}.untold.txt`);
            writeFileSync(kept, then, { mode: 0o600 });
            moved.toldNote += `. The text is kept in ${kept}`;
          } catch {
            // It is still in the conversation of the agent that wrote it.
          }
        }
      } else if (then?.trim()) {
        moved.told = false;
        moved.toldNote = moved.diverged ? "something was said in the old tab after the copy was made" : "the copy could not be shown to hold the conversation";
      }
      status(!moved.verified ? "unverified" : moved.diverged ? "diverged" : "moved", { to: moved.to.blockId, told: moved.told ?? null, note: moved.toldNote ?? moved.oldPaneNote ?? null });
      forget(mine, env);
      return moved;
    }
    await new Promise((done) => setTimeout(done, poll));
  }
}
