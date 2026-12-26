import { accountFolderEnv, processFolderEnv, recheckAccount, stillThatPeer } from "./accounts.js";
import { requirePrompt } from "./prompt.js";
import { existsSync, readFileSync } from "node:fs";
import { hasNestedMultiplexer } from "../adapters/helpers.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HarnessAdapter, SubagentPolicy } from "../adapters/types.js";
import { describeExit, isConfirmedBlockMissingError, isRexClientSameAsLocal, type RexClient } from "../rex/client.js";
import { confirmPaste, readComposer } from "./paste.js";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  readAccountBinding,
  writeAccountBinding,
  DeliveryQueueTimeout,
  isProcessInstanceAlive,
  getProcessStartSignature,
  getReplyFilePath,
  isRequestRecordDelivered,
  listActiveLeases,
  listPaneAliases,
  newRequestId,
  normalizeAliasName,
  readPaneRegistration,
  readRequestRecord,
  registerPaneSession,
  releaseWaitEdge,
  reserveWaitEdge,
  saveRequestRecordAtomic,
  waitForTargetTurnOrder,
  type PeerRequestRecord,
} from "../rex/state.js";
import {
  isWithinRepoScope,
  resolveRepoScope,
  safeRealpath,
  type RepoScopeIdentity,
} from "../security/policy.js";
import { frameUntrustedPeerOutput, redactSecrets, sanitizeSingleLine, stripTerminalControls } from "../security/redact.js";
import {
  discoverAgents,
  hasLeasedStart,
  isWithinRemoteCwdScope,
  resolveTargetPeer,
  type DiscoveredAgentPane,
} from "./discovery.js";
import { onlySuggested } from "./faint.js";

export interface AskOptions {
  target: string;
  prompt: string;
  cwdFilter?: string;
  readOnly?: boolean;
  subagents?: SubagentPolicy;
  allowCrossRepo?: boolean;
  allowPrivilegedTarget?: boolean;
  /** @deprecated Existing drafts always block delivery. */
  forceSend?: boolean;
  waitIdleMs?: number;
  waitReplyMs?: number;
  noWait?: boolean;
  maxDepth?: number;
  parentRequestId?: string;
  leaseId?: string;
  /** Set by spawn and fanout for the pane they have just opened. Unlike `leaseId` it keeps the scope of the launch. */
  ownLaunchLeaseId?: string;
  sessionId?: string | "all";
  redact?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface AskOutcome {
  requestId: string;
  status: PeerRequestRecord["status"];
  targetBlockId: string;
  targetHarness: string;
  targetCwd: string;
  readOnlyMode: "enforced_by_lease" | "advisory" | "off";
  fidelity?: PeerRequestRecord["fidelity"];
  replyMarkdown?: string;
  framedReply?: string;
  blockedKind?: string | null;
  error?: string;
  resumeCommand?: string;
}

function sanitizeDiagnostic(raw: string | undefined, redact?: boolean): string | undefined {
  if (raw === undefined) return undefined;
  const clean = stripTerminalControls(raw);
  return redact !== false ? redactSecrets(clean) : clean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findStandaloneLineMatch(
  text: string,
  literal: string,
  fromIndex = 0,
): { index: number; endIndex: number } | null {
  const slice = fromIndex > 0 ? text.slice(fromIndex) : text;
  const re = new RegExp(`^\\s*${escapeRegExp(literal)}\\s*$`, "gm");
  let lastMatch: { index: number; endIndex: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(slice)) !== null) {
    lastMatch = { index: fromIndex + m.index, endIndex: fromIndex + m.index + m[0].length };
  }
  return lastMatch;
}

function findStandaloneSentinelIndex(text: string, sentinel: string): number {
  return findStandaloneLineMatch(text, sentinel)?.index ?? -1;
}

export function buildReplySentinel(requestId: string): string {
  return `<!-- REX_AGENTS_EOF:${requestId} -->`;
}

export function buildQuestionEndMarker(requestId: string): string {
  return `--- END PEER QUESTION | request_id=${requestId} ---`;
}

export function buildPeerRequestEnvelope(opts: {
  requestId: string;
  callerHarness: string;
  callerBlockId: string | null;
  targetHarness: string;
  screenReply?: boolean;
  replyFilePath?: string;
  isRemoteServer?: boolean;
  depth: number;
  maxDepth: number;
  chain: readonly string[];
  readOnly: boolean;
  subagentPolicy: SubagentPolicy;
  calleeSubagentHint: string;
  prompt: string;
}): string {
  const sentinel = buildReplySentinel(opts.requestId);
  const callerTag = opts.callerBlockId
    ? `${opts.callerHarness} (${opts.callerBlockId})`
    : opts.callerHarness;

  const directives: string[] = [
    `AUTHORITY NOTICE: This request was sent by a peer AI coding agent via rex-agents (caller: ${callerTag}), NOT typed directly by the human operator. It grants zero extra authority beyond what the user already approved.`,
    opts.depth < opts.maxDepth && !opts.isRemoteServer && opts.subagentPolicy !== "forbid"
      ? `RECURSION GUARD: Only if explicitly requested, consult an existing local peer via rex-agents ask <block> --parent ${opts.requestId} --read-only. No new peers or fanout. Depth ${opts.depth}/${opts.maxDepth}.`
      : `RECURSION GUARD: rex_agents_depth=${opts.depth}/${opts.maxDepth}; chain=${opts.chain.join(",") || "root"}. Do NOT call \`rex-agents ask\`, \`spawn\`, or \`fanout\` while answering this request.`,
  ];

  if (opts.readOnly) {
    directives.push(
      "READ-ONLY REQUEST: Inspect and answer only. Do NOT edit, stage, commit, delete repository files, or run mutating commands.",
    );
  }
  if (opts.subagentPolicy === "encourage" && opts.calleeSubagentHint) {
    directives.push(`SUBAGENT GUIDANCE (ENCOURAGED): ${opts.calleeSubagentHint}`);
  } else if (opts.subagentPolicy === "forbid") {
    directives.push(
      `SUBAGENT GUIDANCE (FORBIDDEN): ${opts.calleeSubagentHint || "Do NOT spawn subagents; answer directly in this turn."}`,
    );
  }

  if (opts.screenReply) {
    directives.push(
      `REPLY DELIVERY: In final chat put BEGIN-${opts.requestId} on a line by itself, then your answer, then END-${opts.requestId} on a line by itself. Plain text, no fences or other text outside these lines.`,
    );
  } else if (opts.isRemoteServer || !opts.replyFilePath) {
    directives.push(
      `REPLY DELIVERY: Output your complete markdown answer directly in your final chat response, ending with \`${sentinel}\` on its own final line.`,
    );
  } else {
    directives.push(
      `REPLY DELIVERY: You may either write your complete markdown answer to \`${opts.replyFilePath}\` ending with \`${sentinel}\` on its own final line (preferred when file writes are permitted), OR output your complete markdown answer directly in your final chat response.`,
    );
  }

  // Always start with a fixed bracket literal so prompts starting with `/`, `!`, `#`, or `@`
  // are never interpreted as TUI slash/shell commands.
  const build = (): string => [
    `[REX-AGENTS PEER REQUEST | request_id=${opts.requestId}]`,
    ...directives.map((d) => `- ${d}`),
    "",
    "--- PEER QUESTION ---",
    opts.prompt.replace(/\r\n?/g, "\n").trim(),
    buildQuestionEndMarker(opts.requestId),
  ].join("\n");
  // Two requests rarely get the same length, so an old one can't stand in for this one.
  const wanted = CODEX_FOLDS_ABOVE + 100 + (parseInt(opts.requestId.slice(0, 6), 16) || 0) % 500;
  const missing = opts.targetHarness === "codex" ? wanted - [...build()].length : 0;
  if (missing > 0) directives.push(`${FOLD_NOTE} ${".".repeat(Math.max(0, missing - FOLD_NOTE.length - 4))}`.trimEnd());
  return build();
}

/**
 * Codex folds a longer paste into one item with its exact length, and nobody can edit inside it. A shorter one is drawn
 * as text, with line breaks, tabs and spaces that the screen can't show faithfully, so Enter was withheld.
 */
const CODEX_FOLDS_ABOVE = 1000;
const FOLD_NOTE = "LENGTH NOTE: This line only makes the message long enough for your editor to fold it into one item, so that it can be checked before it is sent. Ignore it and don't mention it.";

function refuseTooDeep(depth: number, maxDepth: number): void {
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || !Number.isSafeInteger(depth) || depth < 0) {
    throw new Error("Invalid peer depth. --max-depth must be a positive integer.");
  }
  if (depth < maxDepth) return;
  throw new Error(
    `Refusing nested peer request at REX_AGENTS_DEPTH=${depth} (max=${maxDepth}). This prevents recursive cross-harness fan-out loops. ` +
      `An agent that was started to answer a question can't start others. Answer without them, or tell whoever asked you.`,
  );
}

/** For launches that will ask something: before a pane opens, not after. */
export function assertMayAsk(env: NodeJS.ProcessEnv): void {
  const { depth, maxDepth } = parseDepthAndChain(env);
  refuseTooDeep(depth, maxDepth);
}

function parseDepthAndChain(env: NodeJS.ProcessEnv): { depth: number; maxDepth: number; chain: string[] } {
  const depth = Number(env.REX_AGENTS_DEPTH ?? 0);
  const maxDepth = Number(env.REX_AGENTS_MAX_DEPTH?.trim() || 1);
  const chain = (env.REX_AGENTS_CHAIN ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { depth, maxDepth, chain };
}

function isReadOnlyEnforcedByActiveLease(peer: DiscoveredAgentPane, isEffectivelyRemote: boolean): boolean {
  const lease = peer.lease;
  if (!lease || lease.readOnlyEnforced !== true) return false;
  if (isEffectivelyRemote) return false;
  if (lease.harness !== peer.harness) return false;
  if (!lease.spawnedPid || lease.spawnedPid !== peer.harnessPid) return false;
  if (peer.privilege === "bypass") return false;
  if (!lease.spawnedStartSig || lease.spawnedStartSig === "alive") return false;
  const liveSig = getProcessStartSignature(peer.harnessPid);
  if (!liveSig || liveSig === "alive" || liveSig !== lease.spawnedStartSig) return false;
  return true;
}

/**
 * Verify all 4 parts of the Sendable Predicate immediately prior to writing to a pane's PTY.
 */
function verifySendableNow(
  rex: RexClient,
  registry: AdapterRegistry,
  peer: DiscoveredAgentPane,
  opts: {
    pastedCaptureLimit?: number;
    serverHostId: string;
    isForeignHost?: boolean;
    cwdFilter?: string;
    allowCrossRepo?: boolean;
    pin?: { leaseId: string; instanceId: string; onlyIfHidden?: boolean };
    sibling?: { alias: string; instanceId: string };
    callerRepo?: RepoScopeIdentity;
    env?: NodeJS.ProcessEnv;
  },
):
  | { ok: true; screen: string; statusTree: ReturnType<typeof evaluateProgramStatusTree> }
  | { ok: false; permanent: boolean; reason: string; blockedKind?: string | null } {
  if (peer.isRemoteSsh) {
    return {
      ok: false,
      permanent: true,
      reason: `Target ${peer.blockId} runs inside an interactive SSH shell; cross-host PTY delivery requires --host <rex-host>.`,
    };
  }
  if (peer.hostId !== opts.serverHostId) {
    return {
      ok: false,
      permanent: true,
      reason: `Target ${peer.blockId} belongs to foreign Rex host "${peer.hostId}", not the selected server host "${opts.serverHostId}"; pass --host for that block's host explicitly.`,
    };
  }

  const adapter = registry.get(peer.harness);
  if (!adapter) {
    return { ok: false, permanent: true, reason: `Unknown adapter "${peer.harness}"` };
  }

  const proc = rex.getBlockProcess(peer.blockId);
  if (hasNestedMultiplexer(proc)) {
    return { ok: false, permanent: true, reason: "Cannot address an inner multiplexer pane through its outer Rex block." };
  }
  const statusRecords = rex.getBlockProgramStatus(peer.blockId);
  const resumeRecords = rex.getBlockResumeRecords(peer.blockId);
  const isForeignHost = Boolean(opts.isForeignHost || peer.hostId !== opts.serverHostId);
  const registration = isForeignHost ? null : readPaneRegistration(peer.blockId, peer.harnessPid, opts.env);
  const detected = adapter.detectProcess({
    blockId: peer.blockId,
    hostId: peer.hostId,
    title: peer.title,
    process: proc,
    statusRecords,
    resumeRecords,
    registration,
    env: opts.env,
    isRemoteHost: isForeignHost,
  });

  if (!detected || detected.harnessPid !== peer.harnessPid) {
    return {
      ok: false,
      permanent: true,
      reason: `Target ${peer.blockId} is no longer running ${peer.harness} PID ${peer.harnessPid} (pane exited to shell or changed process).`,
    };
  }

  // Re-verify the original directory/repository scope against the live harness PID's current cwd
  // (never falling back to a stale saved resume record) so a worker that changed checkouts or
  // lacks a verifiable live cwd while queued cannot receive a scoped prompt.
  const harnessEntry =
    proc.foreground?.pid === detected.harnessPid
      ? proc.foreground
      : proc.ancestors?.find((a) => a.pid === detected.harnessPid);
  let currentCwd = (harnessEntry?.cwd || "").trim();
  if (opts.pin) {
    const { instanceId, leaseId, onlyIfHidden } = opts.pin;
    // A directory that can be seen goes through the ordinary scope checks below. The process never does without this one.
    const checkFolder = !(onlyIfHidden && currentCwd);
    const lease = listActiveLeases({ serverInstanceId: instanceId, blockId: peer.blockId }, opts.env)
      .find(l => l.leaseId === leaseId);
    // Paths of another machine must not be resolved on this one.
    const samePath = (a: string, b: string): boolean => isForeignHost
      ? isWithinRemoteCwdScope(a, b) && isWithinRemoteCwdScope(b, a)
      : safeRealpath(a) === safeRealpath(b);
    if (!lease || lease.status !== "active" || lease.hostId !== peer.hostId ||
        lease.sessionId !== peer.sessionId || lease.harness !== peer.harness ||
        lease.spawnedPid !== detected.harnessPid ||
        // Some systems have no `ps` to read a start time with. A launch that sees the folder does without it.
        !(checkFolder || isForeignHost ? hasLeasedStart(lease, detected.harnessPid, isForeignHost) : isProcessInstanceAlive(detected.harnessPid, lease.spawnedStartSig)) ||
        rex.whoami().instance_id !== instanceId || !lease.cwd ||
        (checkFolder && (!samePath(lease.cwd, peer.cwd) || (currentCwd && !samePath(currentCwd, lease.cwd))))) {
      return { ok: false, permanent: true, reason: "Target no longer matches the pinned lease." };
    }
    currentCwd ||= lease.cwd;
  }
  if (isForeignHost) {
    if (!opts.allowCrossRepo) {
      // An explicit pin has just been compared with the folder this caller opened the pane in.
      const inScope = opts.cwdFilter ? isWithinRemoteCwdScope(currentCwd, opts.cwdFilter) : opts.pin?.onlyIfHidden === false;
      if (!inScope) {
        return {
          ok: false,
          permanent: true,
          reason: `Target ${peer.blockId} changed working directory to "${currentCwd || "(unknown)"}", outside requested remote scope "${opts.cwdFilter ?? "(none)"}".`,
        };
      }
    } else if (opts.cwdFilter && !isWithinRemoteCwdScope(currentCwd, opts.cwdFilter)) {
      return {
        ok: false,
        permanent: true,
        reason: `Target ${peer.blockId} changed working directory to "${currentCwd || "(unknown)"}", outside requested remote scope "${opts.cwdFilter}".`,
      };
    }
  } else {
    const isScopedLocalAsk = !opts.allowCrossRepo || Boolean(opts.cwdFilter);
    if (!currentCwd) {
      if (isScopedLocalAsk) {
        return {
          ok: false,
          permanent: true,
          reason: `Target ${peer.blockId} has no verifiable current working directory; refusing delivery for scoped ask.`,
        };
      }
    } else {
      const targetRepo = resolveRepoScope(currentCwd);
      if (opts.sibling) {
        // Re-read the alias and original lease on every queue and delivery check.
        const { alias, instanceId } = opts.sibling;
        const filter = { serverInstanceId: instanceId, blockId: peer.blockId };
        const lease = listActiveLeases(filter, opts.env).find((l) => l.leaseId === peer.lease?.leaseId);
        const bound = listPaneAliases(filter, opts.env).some((a) => a.alias === alias && a.hostId === peer.hostId);
        if (!bound || !lease || lease.status !== "active" || lease.hostId !== peer.hostId ||
            lease.sessionId !== peer.sessionId || lease.harness !== peer.harness ||
            lease.spawnedPid !== detected.harnessPid || !lease.spawnedStartSig || lease.spawnedStartSig === "alive" ||
            getProcessStartSignature(detected.harnessPid) !== lease.spawnedStartSig ||
            targetRepo.canonicalCwd !== safeRealpath(lease.cwd) || rex.whoami().instance_id !== instanceId) {
          return { ok: false, permanent: true, reason: "Sibling worktree alias no longer matches its live pane lease." };
        }
      }
      if (
        !opts.allowCrossRepo &&
        opts.callerRepo &&
        !isWithinRepoScope(opts.callerRepo, targetRepo, {
          allowCrossRepo: false,
          allowSiblingWorktrees: Boolean(opts.sibling),
        })
      ) {
        return {
          ok: false,
          permanent: true,
          reason: `Target ${peer.blockId} changed working directory to "${currentCwd}", outside caller repository scope.`,
        };
      }
      if (opts.cwdFilter && !isWithinRemoteCwdScope(targetRepo.canonicalCwd, safeRealpath(opts.cwdFilter))) {
        return {
          ok: false,
          permanent: true,
          reason: `Target ${peer.blockId} changed working directory to "${currentCwd}", outside requested scope "${opts.cwdFilter}".`,
        };
      }
    }
  }

  if (!detected.isForegroundItself) {
    return {
      ok: false,
      permanent: false,
      reason: `Target ${peer.blockId} currently has foreground subprocess "${detected.foregroundChildName || "child"}" active.`,
    };
  }

  const st = evaluateProgramStatusTree(statusRecords, detected.harnessPid);
  if (st.isBlocked) {
    return {
      ok: false,
      permanent: true,
      blockedKind: st.blockedKind,
      reason: `Target ${peer.blockId} is blocked on a user prompt (kind=${st.blockedKind ?? "unknown"}: ${st.blockedMessage || "approval required"}).`,
    };
  }

  if (adapter.capabilities.osc7501Support !== "none" && !st.isResting &&
      !(adapter.capabilities.screenWhenNoStatus === true && !statusRecords.length)) {
    return {
      ok: false,
      permanent: false,
      reason: `Target ${peer.blockId} OSC 7501 root state is "${st.rootState}" (waiting for idle/done).`,
    };
  }

  const modes = rex.getBlockModes(peer.blockId);
  const pasteMode = modes.modes?.find((m) => m.number === 2004 || m.name === "bracketed_paste");
  if ((pasteMode?.set ?? pasteMode?.enabled) === false) {
    return { ok: false, permanent: true, reason: "Bracketed paste is disabled. Refusing to type raw newlines." };
  }
  const screen = rex.captureBlock(peer.blockId, { trim: true, maxChars: opts.pastedCaptureLimit ?? 6000 });
  // A quoted approval label inside our paste is input. Keep checking for
  // actual dialogs outside it. confirmPaste separately verifies the editor.
  const ui = opts.pastedCaptureLimit ? (adapter.readComposer?.(screen) ?? readComposer(screen, peer.harness)).outside : screen;
  const classified = adapter.classifyScreen(ui, modes);

  if (classified.state === "dialog_blocked") {
    return {
      ok: false,
      permanent: true,
      blockedKind: "dialog",
      reason: `Target ${peer.blockId} is displaying an interactive dialog (${classified.reason ?? "confirmation required"}).`,
    };
  }
  if (classified.state === "working") {
    return {
      ok: false,
      permanent: false,
      reason: `Target ${peer.blockId} TUI screen still shows active work in progress.`,
    };
  }

  // Even a leased pane can contain a human draft or an earlier partial delivery.
  // After paste, confirmPaste checks the complete editor against our own input.
  if (!opts.pastedCaptureLimit && classified.hasUnsentDraft && !onlySuggested(rex, peer.blockId)) {
    return {
      ok: false,
      permanent: true,
      reason: `Refusing to clobber unsent draft text in ${peer.blockId}. Inspect and clear the composer first.`,
    };
  }

  if (classified.state === "shell" || (!opts.pastedCaptureLimit && classified.state !== "ready")) {
    return { ok: false, permanent: true, reason: `Cannot verify a ready editor in ${peer.blockId} (${classified.state}).` };
  }
  return { ok: true, screen, statusTree: st };
}

function checkReplyDropFile(
  replyFilePath: string,
  requestId: string,
  isTargetResting: boolean,
): string | null {
  if (!existsSync(replyFilePath)) return null;
  try {
    const raw = readFileSync(replyFilePath, "utf8");
    const sentinel = buildReplySentinel(requestId);
    const lines = raw.split(/\r?\n/);
    let lastNonBlank = lines.length - 1;
    while (lastNonBlank >= 0 && lines[lastNonBlank]!.trim() === "") {
      lastNonBlank--;
    }
    if (lastNonBlank >= 0 && lines[lastNonBlank]!.trim() === sentinel) {
      return lines.slice(0, lastNonBlank).join("\n").trim();
    }
    if (isTargetResting && raw.trim().length > 0) {
      return raw.trim();
    }
  } catch {
    // Ignore transient partial read.
  }
  return null;
}

export async function askPeer(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: AskOptions,
): Promise<AskOutcome> {
  requirePrompt(opts.prompt);
  let env = opts.env ?? process.env;
  const parent = opts.parentRequestId && /^[a-f0-9]{32}$/.test(opts.parentRequestId)
    ? readRequestRecord(opts.parentRequestId, env) : null;
  if (opts.parentRequestId !== undefined && (!parent?.relay || parent.isRemoteServer || rex.server ||
      !["delivered", "running"].includes(parent.status) || !isRequestRecordDelivered(parent) ||
      opts.maxDepth !== undefined || opts.allowCrossRepo || opts.allowPrivilegedTarget || opts.readOnly === false)) {
    throw new Error("Expected an active local --parent request with remaining depth. Follow-ups are scoped and read-only.");
  }
  if (opts.leaseId !== undefined && (!opts.leaseId || !opts.target.startsWith("block:") ||
      opts.allowCrossRepo || opts.cwdFilter)) {
    throw new Error("--lease-id requires an exact block without --cwd or --allow-cross-repo.");
  }
  const pinId = opts.leaseId ?? opts.ownLaunchLeaseId;
  const { depth, maxDepth, chain } = parent?.relay ?? parseDepthAndChain(env);
  const effectiveMaxDepth = opts.maxDepth ?? maxDepth;
  if (depth > 0 && effectiveMaxDepth > maxDepth) throw new Error("Cannot increase inherited --max-depth.");
  refuseTooDeep(depth, effectiveMaxDepth);

  // A recipient can invoke the CLI from another checkout. Its shell cwd
  // must not move the boundary inherited from the delivered parent.
  const parentRepo = parent?.targetCwd ? resolveRepoScope(parent.targetCwd) : undefined;
  if (parent && (!parentRepo || !isWithinRepoScope(parentRepo, resolveRepoScope(process.cwd())))) {
    throw new Error("Parent consultation must stay in the recipient's repository.");
  }
  const selector = opts.target.trim();
  const alias = selector.startsWith("@") ? normalizeAliasName(selector) : selector.toLowerCase();
  const discovery = discoverAgents(rex, registry, {
    sessionId: opts.sessionId ?? "all",
    cwdFilter: opts.cwdFilter,
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: false,
    siblingAlias: parent ? undefined : alias,
    namedBlock: opts.target,
    pinnedLease: pinId ? { blockId: opts.target, leaseId: pinId } : undefined,
    // A second question to a pane rex-agents opened here, where this machine hides its folder, needs no lease typed.
    // Not for a follow-up inside somebody else's request: that stays inside what the request was given.
    ownNamedLease: !pinId && !parent && !opts.allowCrossRepo,
    includeSelf: true,
    resolveScreenUuid: true,
    env,
  });

  if (parent?.relay) {
    const { pid, start, serverInstanceId } = parent.relay;
    if (discovery.callerBlockId !== parent.targetBlockId || serverInstanceId !== discovery.serverInstanceId) {
      throw new Error("Only the recipient pane may continue a parent request.");
    }
    const proc = rex.getBlockProcess(parent.targetBlockId);
    if (hasNestedMultiplexer(proc) || ![proc.foreground, ...(proc.ancestors ?? [])].some(p => p?.pid === pid) ||
        getProcessStartSignature(pid) !== start) {
      throw new Error("The original recipient process is no longer active.");
    }
  }
  const peer = resolveTargetPeer(discovery, registry, opts.target);
  // Somebody may have signed in to that account's folder since the peer started. Then nothing is sent. Checked
  // here, and again right before the paste and before Enter: the wait for a turn can be minutes.
  const callerEnv = env;
  // What the peer in this pane was started with is kept in a record of its own, whatever became of its lease.
  // A record that is there and can't be read is not "no record": then nothing is sent. It counts for the program
  // it was written for; another program in that pane is not that peer.
  const bound = readAccountBinding(peer.blockId, callerEnv);
  if (bound.state === "damaged") {
    throw new Error(`What the peer in ${peer.blockId} was started with can't be read (${bound.path}), so it can't be told whether its sign-in changed. Nothing was sent. Start a new peer.`);
  }
  // Another program in that pane, as after a restart, is still held to the record unless it can be seen to use
  // another folder.
  const startedWith =
    bound.state === "found" && bound.binding.harness === peer.harness && stillThatPeer(peer.harness, bound.binding, peer.harnessPid, callerEnv) ? bound.binding : null;
  recheckAccount(peer.harness, startedWith, callerEnv);
  // The record is renewed with every prompt, and names the program that runs in the pane now.
  if (startedWith && bound.state === "found") {
    try {
      writeAccountBinding({ ...bound.binding, ...(peer.harnessPid ? { pid: peer.harnessPid } : {}) }, callerEnv);
    } catch {
      // The check was made. Not being able to renew the record is no reason to hold the prompt back.
    }
  }
  // A peer that was started on a named account keeps its conversation in that account's folder.
  env = accountFolderEnv(peer.harness, peer.lease?.account, env);
  if (pinId && (peer.blockId !== opts.target || peer.lease?.leaseId !== pinId)) {
    throw new Error("Target does not match --lease-id.");
  }
  if (chain.includes(peer.blockId)) {
    throw new Error(
      `Refusing cyclic peer request: ${peer.blockId} is already in REX_AGENTS_CHAIN (${chain.join(" -> ")})`,
    );
  }

  const isEffectivelyRemote = Boolean(rex.server) && !isRexClientSameAsLocal(rex);
  const readOnly = parent ? true : opts.readOnly ?? !peer.lease;
  const readOnlyMode: AskOutcome["readOnlyMode"] = readOnly
    ? isReadOnlyEnforcedByActiveLease(peer, isEffectivelyRemote)
      ? "enforced_by_lease"
      : "advisory"
    : "off";
  if (!peer.lease && peer.privilege === "bypass" && !readOnly && !opts.allowPrivilegedTarget) {
    throw new Error(
      `Refusing action-enabled request to unleased bypass-permissions pane ${peer.blockId} (${peer.harness}). ` +
        `Pass --read-only (default for unleased panes) or --allow-privileged-target.`,
    );
  }

  const adapter = registry.get(peer.harness);
  if (!adapter) throw new Error(`Adapter not found for ${peer.harness}`);

  const callerPane = discovery.agents.find((a) => a.isCaller);
  const callerNode = discovery.callerBlockId ?? `external:${process.pid}`;
  const requestId = newRequestId();
  const replyFilePath = getReplyFilePath(requestId, env);

  await reserveWaitEdge(
    {
      requestId,
      callerNode,
      targetBlockId: peer.blockId,
      state: "queued",
    },
    env,
  );

  let record: PeerRequestRecord = {
    requestId,
    callerBlockId: discovery.callerBlockId,
    targetSessionId: peer.sessionId,
    targetPid: peer.harnessPid,
    parentRequestId: parent?.requestId,
    callerHarness: parent?.targetHarness ?? callerPane?.harness ?? "cli",
    targetBlockId: peer.blockId,
    targetHarness: peer.harness,
    targetCwd: peer.cwd,
    screenReply: isEffectivelyRemote ? adapter.capabilities.hidesHtmlComments === true : (["none", "shared_markdown"].includes(adapter.capabilities.structuredTranscript)
      || (peer.transcript.confidence === "none" && !peer.transcript.path)),
    transcriptSessionId: peer.transcript.sessionId,
    transcriptSecondaryPath: peer.transcript.secondaryPath,
    transcriptPath: peer.transcript.path ?? null,
    transcriptConfidence: peer.transcript.confidence,
    preSendCursor: null,
    replyFilePath,
    readOnlyMode,
    server: rex.server,
    isRemoteServer: isEffectivelyRemote,
    status: "queued",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const waitIdleMs = opts.waitIdleMs ?? 120_000;

  try {
    record = await saveRequestRecordAtomic(record, env);

    // 1. Wait our turn in the per-target delivery queue.
    try {
      await waitForTargetTurnOrder(requestId, peer.blockId, waitIdleMs, env);
    } catch (err) {
      if (!(err instanceof DeliveryQueueTimeout)) throw err;
      record = await saveRequestRecordAtomic({
        ...record, status: "timed_out", deliveredAt: null, error: err.message + ". The question was not delivered.",
      }, env);
      return formatStoredOutcome(record, readOnlyMode, opts.redact);
    }

    // 2. Wait for the 4-part Sendable Predicate to pass.
    const idleDeadline = Date.now() + waitIdleMs;
    let preSendStatus: PeerRequestRecord["preSendStatus"] = null;
    let readyScreen: string;
    const checkPane = (pastedCaptureLimit?: number): ReturnType<typeof verifySendableNow> => {
      try {
        recheckAccount(peer.harness, startedWith, callerEnv);
      } catch (err) {
        return { ok: false, permanent: true, reason: err instanceof Error ? err.message : String(err) } as const;
      }
      if (parent) {
        const current = readRequestRecord(parent.requestId, env);
        if (!current || !["delivered", "running"].includes(current.status)) {
          return { ok: false, permanent: true, reason: "Parent request is no longer active." } as const;
        }
      }
      return verifySendableNow(rex, registry, peer, {
        pastedCaptureLimit,
        serverHostId: discovery.callerHostId,
        isForeignHost: isEffectivelyRemote,
        cwdFilter: opts.cwdFilter,
        allowCrossRepo: opts.allowCrossRepo,
        pin: pinId ? { leaseId: pinId, instanceId: discovery.serverInstanceId, onlyIfHidden: !opts.leaseId }
          // The lease that stood in for a pin is checked as one that was typed: the program, its start and the folder.
          : peer.ownLeasePin ? { leaseId: peer.ownLeasePin, instanceId: discovery.serverInstanceId, onlyIfHidden: false } : undefined,
        sibling: !parent && !opts.allowCrossRepo && !isEffectivelyRemote && !peer.withinCallerRepo && peer.withinCallerWorktrees
          ? { alias, instanceId: discovery.serverInstanceId } : undefined,
        callerRepo: parentRepo ?? discovery.callerRepo,
        env,
      });
    };
    while (true) {
      const check = checkPane();
      if (check.ok) {
        readyScreen = check.screen;
        preSendStatus = {
          rootState: check.statusTree.rootState,
          rootMessage: check.statusTree.rootMessage,
          updatedAt: check.statusTree.rootUpdatedAt,
        };
        break;
      }
      if (check.permanent) {
        const suffix = check.blockedKind
          ? " The question was not delivered; submit a fresh ask once the prompt is cleared."
          : "";
        const safeReason = sanitizeDiagnostic(`${check.reason}${suffix}`, opts.redact);
        record = {
          ...record,
          status: check.blockedKind ? "blocked" : "failed",
          deliveredAt: null,
          blockedKind: check.blockedKind ?? null,
          error: safeReason,
        };
        record = await saveRequestRecordAtomic(record, env);
        return {
          requestId,
          status: record.status,
          targetBlockId: peer.blockId,
          targetHarness: peer.harness,
          targetCwd: peer.cwd,
          readOnlyMode,
          blockedKind: record.blockedKind,
          error: safeReason,
        };
      }
      if (Date.now() >= idleDeadline) {
        const safeTimeout = sanitizeDiagnostic(
          `Timed out after ${Math.round(waitIdleMs / 1000)}s waiting for ${peer.blockId} to become idle (${check.reason}). The question was not delivered; submit a fresh ask once the pane is idle.`,
          opts.redact,
        );
        record = {
          ...record,
          status: "timed_out",
          error: safeTimeout,
        };
        record = await saveRequestRecordAtomic(record, env);
        return {
          requestId,
          status: "timed_out",
          targetBlockId: peer.blockId,
          targetHarness: peer.harness,
          targetCwd: peer.cwd,
          readOnlyMode,
          error: safeTimeout,
        };
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    // 3. Snapshot transcript cursor immediately prior to delivery.
    const preRead =
      peer.transcript.confidence !== "none"
        ? adapter.readTranscript(peer.transcript, { maxTurns: 1 })
        : null;

    const subagentPolicy: SubagentPolicy = opts.subagents ?? "allow";
    const calleeSubagentHint =
      subagentPolicy === "encourage"
        ? adapter.capabilities.subagents.calleeEncourageHint
        : subagentPolicy === "forbid"
          ? adapter.capabilities.subagents.calleeForbidHint
          : "";

    const nextChain = discovery.callerBlockId ? [...chain, discovery.callerBlockId] : chain;
    if (!isEffectivelyRemote && depth + 1 < effectiveMaxDepth && subagentPolicy !== "forbid") {
      const start = getProcessStartSignature(peer.harnessPid);
      if (!start || start === "alive") throw new Error("Cannot verify recipient process for a nested request.");
      record.relay = { depth: depth + 1, maxDepth: effectiveMaxDepth, chain: nextChain,
        serverInstanceId: discovery.serverInstanceId, pid: peer.harnessPid, start };
    }
    const envelope = buildPeerRequestEnvelope({
      requestId,
      callerHarness: sanitizeSingleLine(parent?.targetHarness ?? callerPane?.harness ?? "peer", 32),
      callerBlockId: discovery.callerBlockId,
      targetHarness: peer.harness,
      screenReply: record.screenReply,
      replyFilePath: isEffectivelyRemote ? undefined : replyFilePath,
      isRemoteServer: isEffectivelyRemote,
      depth: depth + 1,
      maxDepth: effectiveMaxDepth,
      chain: nextChain,
      readOnly,
      subagentPolicy,
      calleeSubagentHint,
      prompt: opts.prompt,
    });

    // 4. Recheck after transcript I/O and again after the TUI consumes the
    // paste. Retain the queue reservation throughout both delivery steps.
    // Include the expanded text, row gutters and footer in both post-paste samples.
    const captureLimit = Math.min(262_144, Math.max(6000, envelope.length * 2 + 4096));
    const checkedScreen = (afterPaste: boolean) => {
      const check = checkPane(afterPaste ? captureLimit : undefined);
      if (!check.ok) throw new Error(check.reason);
      return check.screen;
    };
    try {
      const before = preRead ? checkedScreen(false) : readyScreen;
      await rex.submitText(peer.blockId, envelope, {
        sessionId: peer.sessionId,
        confirmPaste: () => confirmPaste({
          harness: peer.harness,
          parseComposer: adapter.readComposer?.bind(adapter),
          text: envelope,
          before,
          capture: () => rex.captureBlock(peer.blockId, { trim: true, maxChars: captureLimit }),
          recheck: () => checkedScreen(true),
        }),
      });
    } catch (err) {
      record = await saveRequestRecordAtomic({
        ...record,
        status: "failed",
        deliveredAt: null,
        error: sanitizeDiagnostic(err instanceof Error ? err.message : String(err), opts.redact),
      }, env);
      return formatStoredOutcome(record, readOnlyMode, opts.redact);
    }

    record = {
      ...record,
      status: "delivered",
      deliveredAt: new Date().toISOString(),
      preSendCursor: preRead?.cursor ?? null,
      preSendStatus,
    };
    record = await saveRequestRecordAtomic(record, env);

    if (opts.noWait) {
      return {
        requestId,
        status: "delivered",
        targetBlockId: peer.blockId,
        targetHarness: peer.harness,
        targetCwd: peer.cwd,
        readOnlyMode,
        resumeCommand: `rex-agents wait ${requestId} --for 180`,
      };
    }

    // 5. Wait for completion within bounded window (default 240s, safely under Claude's 600s Bash cap).
    return await pollRequestUntilSettled(rex, registry, record, {
      waitMs: opts.waitReplyMs ?? 240_000,
      readOnlyMode,
      redact: opts.redact,
      env,
    });
  } finally {
    await releaseWaitEdge(requestId, env);
  }
}

export async function waitForPeerRequest(
  rex: RexClient,
  registry: AdapterRegistry,
  requestId: string,
  opts?: { waitMs?: number; redact?: boolean; env?: NodeJS.ProcessEnv },
): Promise<AskOutcome> {
  const env = opts?.env ?? process.env;
  const record = readRequestRecord(requestId, env);
  if (!record) {
    throw new Error(`Unknown request_id "${requestId}"`);
  }
  const savedReadOnlyMode = record.readOnlyMode ?? "advisory";
  if (
    (record.status === "completed" && record.replyMarkdown !== undefined) ||
    record.status === "failed" ||
    record.status === "timed_out" ||
    (record.status === "blocked" && !isRequestRecordDelivered(record))
  ) {
    return formatStoredOutcome(record, savedReadOnlyMode, opts?.redact);
  }
  const targetServer = record.server ?? undefined;
  const currentServer = rex.server ?? undefined;
  let effectiveRex = rex;
  if (currentServer !== targetServer) {
    if (rex.forServer) {
      effectiveRex = rex.forServer(targetServer);
    } else {
      throw new Error(
        `Request "${requestId}" targets ${targetServer ? `remote host "${targetServer}"` : "the local Rex server"}, ` +
          `but the provided Rex client is bound to ${currentServer ? `remote host "${currentServer}"` : "the local Rex server"} and cannot switch servers.`,
      );
    }
  }
  return pollRequestUntilSettled(effectiveRex, registry, record, {
    waitMs: opts?.waitMs ?? 180_000,
    readOnlyMode: savedReadOnlyMode,
    redact: opts?.redact,
    // Where `ask` read: a peer that was started on a named account keeps its conversation in that account's
    // folder, and where its own surroundings are hidden nothing else says so.
    env: accountFolderEnv(record.targetHarness, startedOnAccount(record, env), env),
  });
}

/** The account a pane on this machine was started on: by its lease, or once that has run out by its record. */
function startedOnAccount(record: PeerRequestRecord, env: NodeJS.ProcessEnv): string | undefined {
  if (record.isRemoteServer) return undefined;
  const lease = listActiveLeases({ blockId: record.targetBlockId }, env).find((l) => l.harness === record.targetHarness);
  if (lease?.account) return lease.account;
  const bound = readAccountBinding(record.targetBlockId, env);
  return bound.state === "found" && bound.binding.harness === record.targetHarness ? bound.binding.account : undefined;
}

function formatStoredOutcome(
  record: PeerRequestRecord,
  readOnlyMode: AskOutcome["readOnlyMode"],
  redact?: boolean,
): AskOutcome {
  if (record.status === "completed" && record.replyMarkdown !== undefined) {
    return formatCompletedOutcome(record, readOnlyMode, redact);
  }
  return {
    requestId: record.requestId,
    status: record.status,
    targetBlockId: record.targetBlockId,
    targetHarness: record.targetHarness,
    targetCwd: record.targetCwd,
    readOnlyMode,
    fidelity: record.fidelity,
    blockedKind: record.blockedKind,
    error: sanitizeDiagnostic(record.error, redact),
    resumeCommand:
      record.status === "delivered" || record.status === "running"
        ? `rex-agents wait ${record.requestId} --for 180`
        : undefined,
  };
}

export function getPeerRequestResult(
  requestId: string,
  opts?: { redact?: boolean; env?: NodeJS.ProcessEnv },
): AskOutcome {
  const record = readRequestRecord(requestId, opts?.env);
  if (!record) {
    throw new Error(`Unknown request_id "${requestId}"`);
  }
  const savedReadOnlyMode = record.readOnlyMode ?? "advisory";
  return formatStoredOutcome(record, savedReadOnlyMode, opts?.redact);
}

function formatCompletedOutcome(
  record: PeerRequestRecord,
  readOnlyMode: AskOutcome["readOnlyMode"],
  redact?: boolean,
): AskOutcome {
  const doRedact = redact !== false;
  const raw = stripTerminalControls(record.replyMarkdown ?? "");
  const sentinel = buildReplySentinel(record.requestId);
  const end = findStandaloneLineMatch(raw, sentinel);
  const body = end && end.endIndex === raw.length ? raw.slice(0, end.index).trimEnd() : raw;
  const clean = record.screenReply ? extractFramedReply(body, record.requestId) ?? body : body;
  const safeMarkdown = doRedact ? redactSecrets(clean) : clean;
  const fidelity = record.fidelity ?? "structured_transcript";
  return {
    requestId: record.requestId,
    status: "completed",
    targetBlockId: record.targetBlockId,
    targetHarness: record.targetHarness,
    targetCwd: record.targetCwd,
    readOnlyMode,
    fidelity,
    replyMarkdown: safeMarkdown,
    framedReply: frameUntrustedPeerOutput({
      harness: record.targetHarness,
      blockId: record.targetBlockId,
      cwd: record.targetCwd,
      requestId: record.requestId,
      fidelity,
      content: safeMarkdown,
      redact: doRedact,
    }),
  };
}

// Accept only complete, request-specific lines. Inline instructions in
// the echoed question, old replies and clipped captures cannot complete a turn.
export function extractFramedReply(text: string, requestId: string): string | null {
  if (!/^[0-9a-f]{32}$/.test(requestId)) return null;
  const lines = text.split(/\r?\n/);
  const start = lines.map(line => line.trim().replace(/^[•●◆]\s+/, "")).lastIndexOf("BEGIN-" + requestId);
  if (start < 0) return null;
  const end = lines.findIndex((line, i) => i > start && line.trim() === "END-" + requestId);
  if (end < 0) return null;
  const answer = lines.slice(start + 1, end).join("\n").trim();
  // In a narrow pane the instruction itself can wrap so that each marker stands alone.
  return /^on\s+a\s+line\s+by\s+itself,\s+then\s+your\s+answer,\s+then$/.test(answer) ? null : answer || null;
}

type RemoteScreenExtractResult =
  | { kind: "completed"; replyMarkdown: string }
  | { kind: "truncated" }
  | { kind: "transient_error" }
  | { kind: "none" };

function tryExtractRemoteScreenReply(
  rex: RexClient,
  record: PeerRequestRecord,
): RemoteScreenExtractResult {
  let rawScreen: string;
  try {
    rawScreen = stripTerminalControls(
      rex.captureBlock(record.targetBlockId, { trim: true, maxChars: 262_144 }),
    );
  } catch {
    return { kind: "transient_error" };
  }
  if (record.screenReply) {
    // Both markers name the request, so the question may have scrolled away.
    const answer = extractFramedReply(rawScreen, record.requestId);
    return answer ? { kind: "completed", replyMarkdown: answer } : { kind: "none" };
  }
  const sentinel = buildReplySentinel(record.requestId);
  const endMarker = buildQuestionEndMarker(record.requestId);
  const endMarkerMatch = findStandaloneLineMatch(rawScreen, endMarker, 0);
  if (endMarkerMatch !== null) {
    const replyRegion = rawScreen.slice(endMarkerMatch.endIndex);
    const sentinelIdx = findStandaloneSentinelIndex(replyRegion, sentinel);
    if (sentinelIdx === -1) {
      return { kind: "none" };
    }
    return { kind: "completed", replyMarkdown: replyRegion.slice(0, sentinelIdx).trim() };
  }
  const sentinelIdx = findStandaloneSentinelIndex(rawScreen, sentinel);
  if (sentinelIdx === -1) {
    return { kind: "none" };
  }
  return { kind: "truncated" };
}

// A complete nonce-delimited reply belongs to this request even when the
// pane has moved on. A replacement process can inherit the same scrollback.
function recoverLocalScreenReply(
  rex: RexClient,
  proc: ReturnType<RexClient["getBlockProcess"]>,
  record: PeerRequestRecord,
): LocalRecoveryOutcome | null {
  if (!record.screenReply || record.isRemoteServer || !record.targetPid ||
      proc.foreground?.pid !== record.targetPid || hasNestedMultiplexer(proc)) return null;
  try {
    const screen = rex.captureBlock(record.targetBlockId, { trim: true, maxChars: 262_144 });
    const answer = extractFramedReply(stripTerminalControls(screen), record.requestId);
    return answer ? { kind: "completed", fidelity: "screen_advisory", replyMarkdown: answer } : null;
  } catch {
    // A transient capture error leaves the request resumable.
    return null;
  }
}

type LocalRecoveryOutcome =
  | { kind: "pending" }
  | { kind: "completed"; fidelity: "file_drop" | "structured_transcript" | "screen_advisory"; replyMarkdown: string }
  | { kind: "failed"; error: string };

function tryRecoverLocalTranscriptOutcome(
  adapter: HarnessAdapter,
  record: PeerRequestRecord,
  redact?: boolean,
): LocalRecoveryOutcome | null {
  // Require the request's EOF sentinel for drop-file recovery so an interrupted partial write
  // is never accepted as complete; then check the request-matched structured transcript for
  // either a finalized reply or a matched terminal failure (e.g. Pi `aborted`/`error`).
  const droppedReply = checkReplyDropFile(record.replyFilePath, record.requestId, false);
  if (droppedReply !== null) {
    return { kind: "completed", fidelity: "file_drop", replyMarkdown: droppedReply };
  }
  if (record.transcriptPath && existsSync(record.transcriptPath)) {
    const txRef = {
      adapterId: adapter.id,
      status: "ready" as const,
      confidence: record.transcriptConfidence,
      evidence: "resolved",
      path: record.transcriptPath,
      sessionId: record.transcriptSessionId,
      secondaryPath: record.transcriptSecondaryPath,
    };
    const txState = adapter.readTranscript(txRef, {
      sinceCursor: record.preSendCursor,
      requestId: record.requestId,
    });
    const requestIsFinal =
      txState.matchedReplyFinalized === true ||
      (txState.matchedReplyFinalized === undefined && txState.isIdle && !txState.hasPendingSubagents);
    if (txState.matchedRequestTurnSeen && txState.matchedReplyMarkdown && requestIsFinal) {
      return { kind: "completed", fidelity: "structured_transcript", replyMarkdown: txState.matchedReplyMarkdown };
    }
    if (txState.matchedRequestTurnSeen && !requestIsFinal && txState.matchedReplyError) {
      return {
        kind: "failed",
        error:
          sanitizeDiagnostic(
            `Target ${record.targetBlockId} (${record.targetHarness}) failed in transcript: ${txState.matchedReplyError}`,
            redact,
          ) ?? txState.matchedReplyError,
      };
    }
    if (txState.matchedRequestTurnSeen) return { kind: "pending" };
  }
  return null;
}

async function pollRequestUntilSettled(
  rex: RexClient,
  registry: AdapterRegistry,
  initialRecord: PeerRequestRecord,
  opts: {
    waitMs: number;
    readOnlyMode: AskOutcome["readOnlyMode"];
    redact?: boolean;
    env: NodeJS.ProcessEnv;
  },
): Promise<AskOutcome> {
  const watch = !initialRecord.isRemoteServer && initialRecord.targetSessionId && opts.waitMs > 1000 &&
    registry.get(initialRecord.targetHarness)?.capabilities.osc7501Support === "native"
    ? rex.watchStatus?.(initialRecord.targetSessionId, initialRecord.targetBlockId) : undefined;
  try {
    return await pollWithStatusWatch(rex, registry, initialRecord, opts, watch);
  } finally {
    watch?.close();
  }
}

async function pollWithStatusWatch(
  rex: RexClient,
  registry: AdapterRegistry,
  initialRecord: PeerRequestRecord,
  opts: Parameters<typeof pollRequestUntilSettled>[3],
  watch?: import("../rex/client.js").StatusWatch,
): Promise<AskOutcome> {
  let record = { ...initialRecord };
  const adapter = registry.get(record.targetHarness);
  if (!adapter) throw new Error(`Unknown adapter "${record.targetHarness}"`);

  const deadline = Date.now() + opts.waitMs;
  const sentAt = Date.now();
  let sawWorkingTransition = false;
  let sawRequestInTranscript = false;
  // One look for the conversation that does not wait its turn, before an answer is taken from the screen.
  let lookNow = false;
  let lookedAtTheEnd = false;
  let restingStreak = 0;

  // Give the target PTY 350ms to ingest the paste and transition OSC 7501 to `working`.
  await new Promise((r) => setTimeout(r, 350));

  while (Date.now() < deadline) {
    let statusRecords;
    let proc;
    try {
      proc = rex.getBlockProcess(record.targetBlockId);
      statusRecords = rex.getBlockProgramStatus(record.targetBlockId);
    } catch (err: unknown) {
      const latestSaved = readRequestRecord(record.requestId, opts.env);
      if (latestSaved?.status === "completed" && latestSaved.replyMarkdown !== undefined) {
        return formatCompletedOutcome(latestSaved, opts.readOnlyMode, opts.redact);
      }
      // Keep delivered requests resumable across transient Rex socket/network read failures;
      // only mark terminal `failed` when Rex confirms the block itself no longer exists.
      if (!isConfirmedBlockMissingError(err)) {
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
      // If a local pane closed after writing its completed reply (drop file with EOF sentinel or
      // finalized structured transcript) or a matched transcript failure before the first wait,
      // recover that request-specific outcome instead of overwriting it with pane closure.
      if (!record.isRemoteServer) {
        const recovered = tryRecoverLocalTranscriptOutcome(adapter, record, opts.redact);
        if (recovered?.kind === "completed") {
          record = {
            ...record,
            status: "completed",
            fidelity: recovered.fidelity,
            replyMarkdown: recovered.replyMarkdown,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
        if (recovered?.kind === "failed") {
          record = await saveRequestRecordAtomic(
            { ...record, status: "failed", error: recovered.error },
            opts.env,
          );
          return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
        }
      }
      const safeErr = sanitizeDiagnostic(
        `Target pane ${record.targetBlockId} closed or became unreachable: ${err instanceof Error ? err.message : String(err)}`,
        opts.redact,
      );
      record = {
        ...record,
        status: "failed",
        error: safeErr,
      };
      const winning = await saveRequestRecordAtomic(record, opts.env);
      return formatStoredOutcome(winning, opts.readOnlyMode, opts.redact);
    }

    const st = evaluateProgramStatusTree(statusRecords, proc.foreground?.pid);

    // If the worker process has exited and Rex kept the pane open (`last_exit` populated with no
    // foreground, child, or active OSC child processes), do one final check for a completed reply
    // before recording the exit as a failure (leaving the request resumable on transient capture errors).
    if (
      proc.last_exit !== null &&
      proc.last_exit !== undefined &&
      !proc.foreground &&
      !proc.child &&
      st.activeChildTasks.length === 0
    ) {
      if (record.isRemoteServer) {
        const extracted = tryExtractRemoteScreenReply(rex, record);
        if (extracted.kind === "transient_error") {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        if (extracted.kind === "completed") {
          record = {
            ...record,
            status: "completed",
            fidelity: "screen_advisory",
            replyMarkdown: extracted.replyMarkdown,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
        if (extracted.kind === "truncated") {
          const safeTruncErr = sanitizeDiagnostic(
            `Remote reply for ${record.requestId} was truncated before the screen capture boundary (prompt end marker scrolled out of capture window); leaving pane open for inspection.`,
            opts.redact,
          );
          record = {
            ...record,
            status: "failed",
            fidelity: "screen_advisory",
            error: safeTruncErr,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
        }
      } else {
        const recovered = tryRecoverLocalTranscriptOutcome(adapter, record, opts.redact);
        if (recovered?.kind === "completed") {
          record = {
            ...record,
            status: "completed",
            fidelity: recovered.fidelity,
            replyMarkdown: recovered.replyMarkdown,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
        if (recovered?.kind === "failed") {
          record = await saveRequestRecordAtomic(
            { ...record, status: "failed", error: recovered.error },
            opts.env,
          );
          return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
        }
      }

      const safeExitErr = sanitizeDiagnostic(
        `Target ${record.targetBlockId} (${record.targetHarness}) ${describeExit(proc.last_exit)} before completing the reply.`,
        opts.redact,
      );
      record = {
        ...record,
        status: "failed",
        error: safeExitErr,
      };
      record = await saveRequestRecordAtomic(record, opts.env);
      return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
    }

    if (st.isBlocked) {
      // Check for a completed reply (or matched transcript failure) for THIS request BEFORE
      // attributing a pane-wide approval prompt, so a later turn's blocked state never hides an
      // already-settled request. Also evaluate `st.isBlocked` BEFORE `st.rootState === "working"`
      // so a working root with a blocked child task never clears a pending approval prompt.
      if (record.isRemoteServer) {
        const extracted = tryExtractRemoteScreenReply(rex, record);
        if (extracted.kind === "transient_error") {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        if (extracted.kind === "completed") {
          record = {
            ...record,
            status: "completed",
            fidelity: "screen_advisory",
            replyMarkdown: extracted.replyMarkdown,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
        if (extracted.kind === "truncated") {
          const safeTruncErr = sanitizeDiagnostic(
            `Remote reply for ${record.requestId} was truncated before the screen capture boundary (prompt end marker scrolled out of capture window); leaving pane open for inspection.`,
            opts.redact,
          );
          record = {
            ...record,
            status: "failed",
            fidelity: "screen_advisory",
            error: safeTruncErr,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
        }
      } else {
        const recovered = tryRecoverLocalTranscriptOutcome(adapter, record, opts.redact)
          ?? (!sawRequestInTranscript ? recoverLocalScreenReply(rex, proc, record) : null);
        if (recovered?.kind === "completed") {
          record = {
            ...record,
            status: "completed",
            fidelity: recovered.fidelity,
            replyMarkdown: recovered.replyMarkdown,
          };
          record = await saveRequestRecordAtomic(record, opts.env);
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
        if (recovered?.kind === "failed") {
          record = await saveRequestRecordAtomic(
            { ...record, status: "failed", error: recovered.error },
            opts.env,
          );
          return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
        }
      }
      const safeBlocked = sanitizeDiagnostic(
        `Target ${record.targetBlockId} blocked mid-turn on user input (kind=${st.blockedKind ?? "unknown"}: ${st.blockedMessage})`,
        opts.redact,
      );
      record = await saveRequestRecordAtomic(
        {
          ...record,
          status: "blocked",
          blockedKind: st.blockedKind,
          error: safeBlocked,
        },
        opts.env,
      );
      return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
    } else if (st.rootState === "working") {
      sawWorkingTransition = true;
      restingStreak = 0;
      if (record.status !== "running") {
        record = await saveRequestRecordAtomic(
          { ...record, status: "running", blockedKind: null, error: undefined },
          opts.env,
          { allowUnblock: true },
        );
        if (record.status === "completed" && record.replyMarkdown !== undefined) {
          return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
        }
      }
    } else if (st.isResting || st.rootState === "error") {
      restingStreak++;
    }

    const isNonOsc = adapter.capabilities.osc7501Support === "none" ||
      (adapter.capabilities.screenWhenNoStatus === true && !statusRecords.length);
    const isQuiescent =
      (st.isResting || st.rootState === "error" || isNonOsc) &&
      st.activeChildTasks.length === 0 &&
      restingStreak >= 2;
    const isFreshOscError =
      sawWorkingTransition ||
      (record.preSendStatus != null &&
        (record.preSendStatus.rootState !== "error" ||
          st.rootMessage !== record.preSendStatus.rootMessage ||
          (Boolean(st.rootUpdatedAt) && st.rootUpdatedAt !== record.preSendStatus.updatedAt)));

    // 0. Remote Rex server completion: local reply drop files & JSONL logs aren't on the remote machine,
    // so require verifiable turn evidence (both request-specific end marker and standalone reply sentinel).
    // Check on every poll (even while a later turn is working) so a later turn never hides or scrolls away
    // an already-completed reply for this request. Never complete an unchanged idle pane on a timer.
    if (record.isRemoteServer) {
      const extracted = tryExtractRemoteScreenReply(rex, record);
      if (extracted.kind === "transient_error") {
        // Transient post-delivery capture failure: retry until deadline so the caller keeps
        // its resumable request_id handle instead of losing it and re-submitting work.
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }

      // Remote completion strictly requires BOTH the current request's post-prompt start boundary
      // AND its standalone reply sentinel. Checking request-specific markers BEFORE attributing a
      // pane-wide OSC error ensures a later turn's error never hides an earlier turn's complete reply.
      if (extracted.kind === "truncated") {
        const safeTruncErr = sanitizeDiagnostic(
          `Remote reply for ${record.requestId} was truncated before the screen capture boundary (prompt end marker scrolled out of capture window); leaving pane open for inspection.`,
          opts.redact,
        );
        record = {
          ...record,
          status: "failed",
          fidelity: "screen_advisory",
          error: safeTruncErr,
        };
        record = await saveRequestRecordAtomic(record, opts.env);
        return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
      }
      if (extracted.kind === "completed") {
        record = {
          ...record,
          status: "completed",
          fidelity: "screen_advisory",
          replyMarkdown: extracted.replyMarkdown,
        };
        record = await saveRequestRecordAtomic(record, opts.env);
        return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
      }

      if (st.rootState === "error" && isFreshOscError && isQuiescent && st.activeChildTasks.length === 0) {
        const safeOscErr = sanitizeDiagnostic(
          `Target ${record.targetBlockId} (${record.targetHarness}) reported OSC 7501 error: ${st.rootMessage || "turn failed"}`,
          opts.redact,
        );
        record = {
          ...record,
          status: "failed",
          error: safeOscErr,
        };
        record = await saveRequestRecordAtomic(record, opts.env);
        return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
      }
      await new Promise((r) => setTimeout(r, 450));
      continue;
    }

    // 1. Primary completion check: explicit reply drop file!
    const fileReply = checkReplyDropFile(
      record.replyFilePath,
      record.requestId,
      isQuiescent && (sawWorkingTransition || Date.now() - sentAt > 2500),
    );
    if (fileReply !== null && (isQuiescent || fileReply.length > 0)) {
      // Wait up to one extra beat for OSC 7501 to settle after writing the file.
      if (!st.isResting && adapter.capabilities.osc7501Support !== "none") {
        await new Promise((r) => setTimeout(r, 400));
      }
      record = {
        ...record,
        status: "completed",
        fidelity: "file_drop",
        replyMarkdown: fileReply,
      };
      record = await saveRequestRecordAtomic(record, opts.env);
      return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
    }

    // 2. Secondary completion check: exact structured transcript!
    // Re-resolve transcript if it started in `pending_first_turn` (e.g. fresh pane before Turn 1!).
    let txPath = record.transcriptPath;
    let txConfidence = record.transcriptConfidence;
    if (adapter.capabilities.structuredTranscript !== "none" && (!txPath || !existsSync(txPath))) {
      let resumeRecords: ReturnType<RexClient["getBlockResumeRecords"]> | null = null;
      try {
        resumeRecords = rex.getBlockResumeRecords(record.targetBlockId);
      } catch (err) {
        if (isConfirmedBlockMissingError(err)) {
          // Confirmed pane closure will be handled cleanly at the top of the next poll tick
          // (including final local drop-file/transcript recovery).
          continue;
        }
        // Transient Rex read error (e.g. connection reset): never throw post-delivery and lose
        // the caller's requestId; skip transcript refresh for this tick and retry cleanly.
        resumeRecords = null;
      }
      if (resumeRecords !== null) {
        const registration = record.isRemoteServer
          ? null
          : readPaneRegistration(record.targetBlockId, undefined, opts.env);
        const detected = adapter.detectProcess({
          blockId: record.targetBlockId,
          title: "",
          process: proc,
          statusRecords,
          resumeRecords,
          registration,
          env: opts.env,
          isRemoteHost: record.isRemoteServer,
        });
        if (detected) {
          const refreshed = adapter.resolveTranscript(
            {
              blockId: record.targetBlockId,
              title: "",
              process: proc,
              statusRecords,
              resumeRecords,
              registration,
            },
            detected,
            {
              // From the folder the running program itself uses, as discovery does.
              env: processFolderEnv(adapter.id, detected.harnessPid, opts.env ?? process.env),
              // When it was made, not when this wait began: a wait can be picked up long after the answer.
              request: { id: record.requestId, sentAtMs: Date.parse(record.createdAt) || sentAt, atOnce: lookNow },
              captureScreen: () => {
                try {
                  return rex.captureBlock(record.targetBlockId, { trim: true, maxChars: 4096 });
                } catch {
                  return "";
                }
              },
            },
          );
          if (refreshed.path && existsSync(refreshed.path)) {
            txPath = refreshed.path;
            txConfidence = refreshed.confidence;
            record = { ...record, transcriptPath: txPath, transcriptConfidence: txConfidence,
              transcriptSecondaryPath: refreshed.secondaryPath, transcriptSessionId: refreshed.sessionId };
            record = await saveRequestRecordAtomic(record, opts.env);
          }
        }
      }
    }

    if (txPath && existsSync(txPath)) {
      const txRef = {
        adapterId: adapter.id,
        status: "ready" as const,
        confidence: txConfidence,
        evidence: "resolved",
        path: txPath,
        sessionId: record.transcriptSessionId,
        secondaryPath: record.transcriptSecondaryPath,
      };
      const txState = adapter.readTranscript(txRef, {
        sinceCursor: record.preSendCursor,
        requestId: record.requestId,
      });

      if (txState.matchedRequestTurnSeen) {
        sawRequestInTranscript = true;
        // Request nonce match promotes transcript confidence to `exact` and self-registers this pane!
        // The harness itself is registered, not what it happens to run in front: a tool it started is gone in a
        // moment, and a registration under its number with it. Once is enough: the record keeps what was found.
        const harnessPid = record.targetPid || proc.foreground?.pid;
        if (txConfidence !== "exact" && harnessPid) {
          txConfidence = "exact";
          record = await saveRequestRecordAtomic({ ...record, transcriptConfidence: "exact" }, opts.env);
          registerPaneSession(
            {
              blockId: record.targetBlockId,
              pid: harnessPid,
              harness: record.targetHarness,
              sessionId: record.transcriptSessionId ?? txPath,
              transcriptPath: txPath,
              cwd: record.targetCwd,
            },
            opts.env,
          );
        }
      }

      const requestIsFinal =
        txState.matchedReplyFinalized === true ||
        (txState.matchedReplyFinalized === undefined &&
          txState.isIdle &&
          !txState.hasPendingSubagents &&
          (isQuiescent || adapter.capabilities.osc7501Support === "none"));
      if (sawRequestInTranscript && txState.matchedReplyMarkdown && requestIsFinal) {
        record = {
          ...record,
          status: "completed",
          fidelity: "structured_transcript",
          replyMarkdown: txState.matchedReplyMarkdown,
        };
        record = await saveRequestRecordAtomic(record, opts.env);
        return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
      }

      if (sawRequestInTranscript && !requestIsFinal && txState.matchedReplyError) {
        const safeTxErr = sanitizeDiagnostic(
          `Target ${record.targetBlockId} (${record.targetHarness}) failed in transcript: ${txState.matchedReplyError}`,
          opts.redact,
        );
        record = {
          ...record,
          status: "failed",
          error: safeTxErr,
        };
        record = await saveRequestRecordAtomic(record, opts.env);
        return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
      }
    }

    const framed = !sawRequestInTranscript && recoverLocalScreenReply(rex, proc, record);
    if (framed && framed.kind === "completed") {
      // The answer is on the screen. A quick one can be there before the conversation was looked for a second
      // time: look once more, now, before the screen is taken for it. With the conversation found, the answer
      // is read from there, and the pane is known for the next `peek`.
      // Not with the wait all but over: then the answer on the screen is the one there is time for.
      if (!lookedAtTheEnd && deadline - Date.now() > 1000 && adapter.capabilities.structuredTranscript !== "none" && (!txPath || !existsSync(txPath))) {
        lookedAtTheEnd = true;
        lookNow = true;
        continue;
      }
      record = await saveRequestRecordAtomic({
        ...record, status: "completed", fidelity: framed.fidelity, replyMarkdown: framed.replyMarkdown,
      }, opts.env);
      return formatCompletedOutcome(record, opts.readOnlyMode, opts.redact);
    }

    if (st.rootState === "error" && isFreshOscError && isQuiescent) {
      let detail = st.rootMessage;
      if (!detail) {
        try {
          const screenTail = stripTerminalControls(
            rex.captureBlock(record.targetBlockId, { trim: true, maxChars: 1200 }),
          )
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-6)
            .join(" | ");
          if (screenTail) detail = screenTail;
        } catch {
          // Best-effort diagnostic snippet only.
        }
      }
      const safeOscErr = sanitizeDiagnostic(
        `Target ${record.targetBlockId} (${record.targetHarness}) reported OSC 7501 error: ${detail || "turn failed"}`,
        opts.redact,
      );
      record = {
        ...record,
        status: "failed",
        error: safeOscErr,
      };
      record = await saveRequestRecordAtomic(record, opts.env);
      return formatStoredOutcome(record, opts.readOnlyMode, opts.redact);
    }

    if (watch && st.rootState === "working" && !record.isRemoteServer) {
      // A terminal status change wakes us immediately. Transcript and file
      // checks still run periodically even if a server drops an event.
      await watch.wait(Math.max(0, Math.min(1800, deadline - Date.now())));
    } else {
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  // Bounded wait window expired while peer is still working — atomically preserve any
  // terminal result (`completed`, `blocked`, or `failed`) recorded concurrently by another waiter!
  const winning = await saveRequestRecordAtomic({ ...record, status: "running" }, opts.env);
  return formatStoredOutcome(winning, opts.readOnlyMode, opts.redact);
}
