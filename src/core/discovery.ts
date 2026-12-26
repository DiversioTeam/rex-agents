import { accountFolderEnv, processFolderEnv } from "./accounts.js";
import { posix as posixPath } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import { hasNestedMultiplexer, isShellProcessName } from "../adapters/helpers.js";
import type { BlockInspectionSnapshot, HarnessCapabilities, TranscriptRef } from "../adapters/types.js";
import { hasOtherWay, isRexClientSameAsLocal, type RexClient, type RexHostEntry, sameMachineAs, shortProblem } from "../rex/client.js";
import { evaluateProgramStatusTree, type EvaluatedStatusTree } from "../rex/osc.js";
import {
  getProcessStartSignature,
  listActiveLeases,
  listPaneAliases,
  normalizeAliasName,
  readMovedAway,
  readPaneRegistration,
  type PaneAliasRecord,
  type PaneLease,
} from "../rex/state.js";
import {
  detectPrivilegePosture,
  isWithinRepoScope,
  resolveRepoScope,
  safeRealpath,
  type PrivilegePosture,
  type RepoScopeIdentity,
} from "../security/policy.js";
import { redactSecrets, sanitizeSingleLine, stripTerminalControls } from "../security/redact.js";
import { onlySuggested } from "./faint.js";

function sanitizeHostError(err: unknown): string {
  let raw = "Unknown error";
  try {
    raw = err instanceof Error ? String(err.message) : String(err);
  } catch {
    raw = "Unknown error";
  }
  return redactSecrets(stripTerminalControls(raw));
}

function normalizeRemotePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const normalized = posixPath.normalize(trimmed);
  if (normalized === "/") return "/";
  return normalized.replace(/\/+$/, "");
}

export function isWithinRemoteCwdScope(paneCwd: string, cwdFilter: string): boolean {
  const normPane = normalizeRemotePath(paneCwd);
  const normFilter = normalizeRemotePath(cwdFilter);
  if (!normPane || !normFilter) return false;
  if (normFilter === "/") return normPane.startsWith("/");
  return normPane === normFilter || normPane.startsWith(`${normFilter}/`);
}

/**
 * The start time proves that a local PID was not reused. Another machine's
 * start times cannot be read from here, so a remote pin rests on the block,
 * server instance, session, harness and PID that spawn has just recorded.
 */
export function hasLeasedStart(lease: PaneLease, pid: number, isForeignHost: boolean): boolean {
  if (isForeignHost) return true;
  return Boolean(lease.spawnedStartSig) && lease.spawnedStartSig !== "alive" &&
    getProcessStartSignature(pid) === lease.spawnedStartSig;
}

export interface HiddenAgent {
  harness: string;
  /** Only for a pane this person opened with rex-agents, or the one that was asked for by its ID. */
  blockId?: string;
  /** Only when the lease still holds, so --lease-id works. */
  leaseId?: string;
  /** The pane was not asked for by its ID or name, and asking it that way would reach it. */
  byName?: boolean;
}

function describeHiddenDirectory(pane: HiddenAgent, server?: string, reading = false): string {
  const host = server ? ` --host ${sanitizeSingleLine(server, 60)}` : "";
  // A typed lease is taken by `ask` only. Reading has the wider scope left.
  if (reading && pane.blockId && pane.leaseId && !pane.byName) {
    return `${pane.blockId} runs ${pane.harness}, but its machine doesn't show the folder it works in, so it can't be checked against your scope. ` +
      `You opened it: to read it, use rex-agents peek ${pane.blockId}${host} --allow-cross-repo without --cwd.`;
  }
  return `${pane.blockId ?? `An agent here`} runs ${pane.harness}, but its machine doesn't show the folder it works in, so it can't be checked against your scope. ` +
    (pane.blockId && pane.leaseId
      ? (pane.byName
        ? `rex-agents opened it: ask or peek it by that ID or by its name${host ? "" : `, for example rex-agents ask ${pane.blockId}`}. Or use --allow-cross-repo without --cwd.`
        : `You opened it: use rex-agents ask ${pane.blockId}${host} --lease-id ${pane.leaseId} without --cwd, or --allow-cross-repo without --cwd.`)
      : "If you may work outside this repository, use --allow-cross-repo without --cwd.");
}

export interface DiscoveredAgentPane {
  /** Set where the folder is hidden and the lease rex-agents opened the pane with stands in for it. */
  ownLeasePin?: string;
  hostId: string;
  server?: string;
  isForeignHost: boolean;
  isRemoteSsh: boolean;
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  windowLabel: string;
  isFocusedByUser: boolean;
  blockId: string;
  blockLabel: string;
  aliases?: string[];
  harness: string;
  displayName: string;
  harnessPid: number;
  isForegroundItself: boolean;
  foregroundChildName?: string;
  cwd: string;
  repoRoot: string | null;
  withinCallerRepo: boolean;
  withinCallerWorktrees: boolean;
  state: "idle" | "done" | "working" | "blocked" | "error" | "unknown";
  isReadyToReceive: boolean;
  blockedKind: string | null;
  statusMessage: string;
  activeChildTasks: Array<{ id: string; state: string; title: string }>;
  title: string;
  privilege: PrivilegePosture;
  /** Its conversation was moved to another account, and its names went with it. It answers to no name any more. */
  movedTo?: { blockId: string; account: string; aliases: string[] };
  transcript: TranscriptRef;
  lease: PaneLease | null;
  isCaller: boolean;
  capabilities: HarnessCapabilities;
  statusTree: EvaluatedStatusTree;
}

const ALL_REGISTERED_ALIASES = Symbol("allRegisteredAliases");

function getAllRegisteredAliases(discovery: DiscoveryResult): readonly PaneAliasRecord[] | undefined {
  const internal = (discovery as DiscoveryResult & { [ALL_REGISTERED_ALIASES]?: readonly PaneAliasRecord[] })[
    ALL_REGISTERED_ALIASES
  ];
  return internal ?? discovery.registeredAliases;
}

export interface DiscoveryResult {
  callerBlockId: string | null;
  callerWindowId: string | null;
  callerSessionId: string | null;
  callerHostId: string;
  server?: string;
  serverInstanceId: string;
  callerRepo: RepoScopeIdentity;
  registeredAliases?: readonly PaneAliasRecord[];
  agents: DiscoveredAgentPane[];
  /** Panes that didn't answer. An agent may be in one of them. */
  unreadPanes?: number;
  /** A block ID that was asked for on another machine and names no pane that was opened from here. */
  notOpenedFromHere?: string;
  /** Agents that may be in scope, left out because the operating system hides their directory. */
  hiddenDirectory?: HiddenAgent[];
}

export interface MultiHostDiscoveryResult {
  agents: DiscoveredAgentPane[];
  hostResults: Array<{ host: string; serverInstanceId: string; hostId: string; agentCount: number }>;
  hostErrors: Array<{ host: string; error: string }>;
  /** Machines that answered, with something about them a person should know. */
  hostWarnings: Array<{ host: string; warning: string }>;
  hiddenDirectory?: (HiddenAgent & { host?: string })[];
}

export interface DiscoverOptions {
  sessionId?: string | "all";
  harnessFilter?: string;
  cwdFilter?: string;
  idleOnly?: boolean;
  allowCrossRepo?: boolean;
  allowSiblingWorktrees?: boolean;
  /** Only this registered lease can be considered from a sibling checkout. */
  siblingAlias?: string;
  pinnedLease?: { blockId: string; leaseId: string };
  /** What a person asked for: a block ID or an alias. A refusal may name that block. */
  namedBlock?: string;
  /**
   * The pane that was asked for by its ID or its name counts as pinned to the lease rex-agents opened it with,
   * where this machine hides the folder it works in. That is what `--lease-id` says in so many words, and what
   * the refusal used to ask for. Whoever sends to it checks the lease and the program again before a paste and
   * before Enter.
   */
  ownNamedLease?: boolean;
  includeSelf?: boolean;
  resolveScreenUuid?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class AmbiguousTargetError extends Error {
  readonly code = "AMBIGUOUS_TARGET";
  readonly candidates: DiscoveredAgentPane[];
  constructor(query: string, candidates: DiscoveredAgentPane[]) {
    const lines = candidates.map(
      (c) =>
        `  - ${c.blockId} | ${c.harness} | tab="${c.windowLabel}" | state=${c.state} | cwd=${c.cwd}${c.title ? ` | title="${c.title}"` : ""}`,
    );
    super(
      `Ambiguous target "${query}" matched ${candidates.length} agent panes. Specify an exact block_id (or unique window label):\n${lines.join("\n")}`,
    );
    this.name = "AmbiguousTargetError";
    this.candidates = candidates;
  }
}

export function discoverAgents(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: DiscoverOptions = {},
): DiscoveryResult {
  const env = opts.env ?? process.env;
  const isRemoteServer = Boolean(rex.server);
  const who = rex.whoami();
  // Even when addressed via a host label/address, if the server reports this caller's block
  // or shares the local Rex server's instance_id, preserve caller identity and local repo rules.
  const isSameLocalInstance = isRexClientSameAsLocal(rex, who);
  const isEffectivelyRemote = isRemoteServer && !isSameLocalInstance;
  const callerBlockId = isSameLocalInstance ? env.REX_BLOCK?.trim() || who.block_id || null : null;
  const callerSessionId = isSameLocalInstance ? who.session_id || null : null;
  const callerWindowId = isSameLocalInstance ? who.window_id || null : null;
  // Always anchor local repository authorization to the caller's actual working directory;
  // `opts.cwdFilter` only narrows results within authorized scope (or scopes a remote host).
  const callerRepo = resolveRepoScope(process.cwd());
  const localCwdFilter = !isEffectivelyRemote && opts.cwdFilter ? safeRealpath(opts.cwdFilter) : undefined;

  const allSessions = rex.listSessions();
  const targetSessions =
    opts.sessionId && opts.sessionId !== "all"
      ? allSessions.filter((s) => s.session_id === opts.sessionId || s.label === opts.sessionId)
      : opts.sessionId === "all" || !callerSessionId
        ? allSessions
        : allSessions.filter((s) => s.session_id === callerSessionId);

  const activeLeases = listActiveLeases({ serverInstanceId: who.instance_id }, env);
  const leaseByBlock = new Map<string, PaneLease>();
  for (const l of activeLeases) {
    if (l.blockId) leaseByBlock.set(l.blockId, l);
  }

  const activeAliases = listPaneAliases({ serverInstanceId: who.instance_id }, env);
  const siblingBlock = opts.siblingAlias
    ? activeAliases.find((a) => a.alias === opts.siblingAlias && a.hostId === who.host_id)?.blockId
    : undefined;
  const aliasesByBlock = new Map<string, string[]>();
  for (const al of activeAliases) {
    const list = aliasesByBlock.get(al.blockId) ?? [];
    list.push(al.alias);
    aliasesByBlock.set(al.blockId, list);
  }

  const namedAlias = opts.namedBlock?.trim().replace(/^@/, "").toLowerCase();
  const namedBlock = activeAliases.find((al) => al.alias === namedAlias && al.hostId === who.host_id)?.blockId ?? opts.namedBlock?.trim();
  const agents: DiscoveredAgentPane[] = [];
  let unread = 0;
  let namedOpenedHere = false;
  const hiddenDirectory: NonNullable<DiscoveryResult["hiddenDirectory"]> = [];

  for (const sess of targetSessions) {
    const batch = rex.discoverSession?.(sess.session_id);
    let activeWinId: string | undefined;
    const focusedBlockIds = new Set<string>();
    const winLabelById = new Map<string, string>();

    try {
      const inspected = batch?.view ?? rex.inspectSession(sess.session_id);
      activeWinId = inspected.active_window_id;
      for (const w of inspected.windows ?? []) {
        winLabelById.set(w.window_id, sanitizeSingleLine(w.label, 120));
        if (w.window_id === activeWinId && w.focused_block_id) {
          focusedBlockIds.add(w.focused_block_id);
        }
      }
    } catch {
      for (const w of rex.listWindows(sess.session_id)) {
        winLabelById.set(w.window_id, sanitizeSingleLine(w.label, 120));
      }
    }

    for (const blk of batch?.blocks ?? rex.listBlocks(sess.session_id)) {
      if (namedBlock === blk.block_id && leaseByBlock.has(blk.block_id)) namedOpenedHere = true;
      if (blk.creator_name && !blk.creator_name.includes("terminal")) continue;
      const blockHostId = blk.host_id || who.host_id;
      const isForeignHost = isEffectivelyRemote || blockHostId !== who.host_id;

      let proc;
      let statusRecords;
      let resumeRecords;
      let rawTitle = "";
      try {
        const pane = batch?.terminals.get(blk.block_id);
        proc = pane?.process ?? rex.getBlockProcess(blk.block_id);
        statusRecords = pane?.status ?? rex.getBlockProgramStatus(blk.block_id);
        resumeRecords = pane?.resume ?? rex.getBlockResumeRecords(blk.block_id);
        rawTitle = pane?.title ?? rex.getBlockTitle(blk.block_id);
      } catch {
        unread++;
        continue;
      }

      const registration = isForeignHost ? null : readPaneRegistration(blk.block_id, undefined, env);
      // A peer started on a named account keeps its conversations in that account's folder, not the caller's.
      const started = isForeignHost ? undefined : leaseByBlock.get(blk.block_id);
      const paneEnv = accountFolderEnv(started?.harness ?? "", started?.account, env);

      // Skip plain idle login shells. Shells executing a script (foreground or ancestor),
      // reporting OSC 7501 app status, or matching a live local pane registration must still
      // reach adapter detection.
      const allProcessEntries = [proc.foreground, ...(proc.ancestors ?? [])].filter(Boolean);
      const hasShellScript = allProcessEntries.some((entry) => Boolean(entry?.script?.trim()));
      const hasMatchingRegistration = Boolean(
        registration && allProcessEntries.some((entry) => entry?.pid === registration.pid),
      );
      if (
        proc.foreground &&
        isShellProcessName(proc.foreground.name) &&
        !hasShellScript &&
        statusRecords.length === 0 &&
        !hasMatchingRegistration &&
        (!proc.ancestors || proc.ancestors.every((a) => isShellProcessName(a.name)))
      ) {
        continue;
      }

      // Rex addresses the outer TTY. A nested host can change inner focus
      // without changing the outer PID or the visible agent's OSC records.
      if (hasNestedMultiplexer(proc)) continue;
      const snapshot: BlockInspectionSnapshot = {
        blockId: blk.block_id,
        hostId: blockHostId,
        windowLabel: blk.window_id ? winLabelById.get(blk.window_id) : undefined,
        title: rawTitle,
        process: proc,
        statusRecords,
        resumeRecords,
        registration,
        env: paneEnv,
        isRemoteHost: isForeignHost,
      };

      let matchedAdapter = undefined;
      let detected = null;
      for (const adapter of registry.list()) {
        if (!adapter.capabilities.interactiveTui) continue;
        const d = adapter.detectProcess(snapshot);
        if (d) {
          matchedAdapter = adapter;
          detected = d;
          break;
        }
      }
      if (!matchedAdapter || !detected) continue;

      if (opts.harnessFilter) {
        const want = registry.get(opts.harnessFilter);
        if (want && want.id !== matchedAdapter.id) continue;
        if (!want && matchedAdapter.id !== opts.harnessFilter.toLowerCase()) continue;
      }

      const isCaller = callerBlockId === blk.block_id;
      if (!opts.includeSelf && isCaller) {
        // Note: `list` usually passes `includeSelf: true` so caller sees itself labeled, while `resolveTargetPeer` excludes self.
      }

      const harnessEntry =
        proc.foreground?.pid === detected.harnessPid
          ? proc.foreground
          : proc.ancestors?.find((a) => a.pid === detected.harnessPid);
      // Scope authorization MUST rely on the matched live harness process's cwd, never a stale
      // saved resume record whose directory may no longer reflect where the worker is running.
      const lease = leaseByBlock.get(blk.block_id);
      const leaseHolds = Boolean(lease && lease.status === "active" && lease.cwd &&
        lease.spawnedPid === detected.harnessPid && lease.harness === matchedAdapter.id &&
        lease.hostId === blockHostId && lease.sessionId === sess.session_id &&
        hasLeasedStart(lease, detected.harnessPid, isForeignHost));
      // Only a pin can opt into launch-directory scope: one that was typed, or the one a name stands for below.
      // askPeer validates the lease and live PID again before paste and Enter.
      const saidPin = leaseHolds && opts.pinnedLease?.blockId === blk.block_id && opts.pinnedLease.leaseId === lease!.leaseId;
      // A pane rex-agents opened on this machine, asked for by its ID or its name, with nothing to see of its
      // folder: the lease it was opened with stands in for the pin nobody typed. Another machine keeps its own
      // rule (a typed pin, --cwd or --allow-cross-repo), whether its folders can be seen or not.
      const ownPin = !saidPin && !opts.pinnedLease && opts.ownNamedLease === true && leaseHolds && namedBlock === blk.block_id &&
        blockHostId === who.host_id && !isEffectivelyRemote && !isCaller && !(harnessEntry?.cwd || "").trim();
      const pinHolds = saidPin || ownPin;
      const launchCwd = pinHolds ? lease!.cwd : "";
      const liveCwd = (harnessEntry?.cwd || "").trim() || launchCwd;
      const paneCwd =
        liveCwd ||
        resumeRecords.find((r) => (!r.owner?.pid || r.owner.pid === detected.harnessPid) && r.cwd)?.cwd ||
        "";
      const targetRepo = isForeignHost || !liveCwd
        ? { canonicalCwd: liveCwd, gitWorktreeRoot: null, gitCommonDir: null }
        : resolveRepoScope(liveCwd);

      const withinCallerRepo =
        !isForeignHost &&
        Boolean(liveCwd) &&
        isWithinRepoScope(callerRepo, targetRepo, { allowCrossRepo: false, allowSiblingWorktrees: false });
      const withinCallerWorktrees =
        !isForeignHost &&
        Boolean(liveCwd) &&
        isWithinRepoScope(callerRepo, targetRepo, { allowCrossRepo: false, allowSiblingWorktrees: true });

      const leaveOut = (): void => {
        if (liveCwd || isCaller || blockHostId !== who.host_id) return;
        const named = namedBlock === blk.block_id;
        if (leaseHolds) {
          // Whether --lease-id would be accepted, by the rules askPeer uses for it.
          const within = (allowSiblingWorktrees: boolean) => isEffectivelyRemote ||
            isWithinRepoScope(callerRepo, resolveRepoScope(lease!.cwd), { allowCrossRepo: false, allowSiblingWorktrees });
          const pinWorks = within(false);
          // The folder it was opened in is known, so an agent for something else stays out silently.
          const filter = isEffectivelyRemote ? opts.cwdFilter : localCwdFilter;
          const inScope = (within(opts.allowSiblingWorktrees ?? true) || opts.allowCrossRepo) && (!filter || isWithinRemoteCwdScope(lease!.cwd, filter));
          if (!inScope && !named) return;
          hiddenDirectory.push({ harness: matchedAdapter.id, blockId: sanitizeSingleLine(blk.block_id, 100), ...(pinWorks ? { leaseId: lease!.leaseId } : {}),
            ...(pinWorks && !named && !isEffectivelyRemote ? { byName: true } : {}) });
        } else if (named || !isEffectivelyRemote || opts.cwdFilter) {
          hiddenDirectory.push({ harness: matchedAdapter.id, ...(named ? { blockId: sanitizeSingleLine(blk.block_id, 100) } : {}) });
        }
      };
      if (isEffectivelyRemote) {
        if (!opts.allowCrossRepo) {
          // This caller chose the folder of a pinned pane when it opened it. askPeer checks that it is still there.
          if (opts.cwdFilter ? !isWithinRemoteCwdScope(liveCwd, opts.cwdFilter) : !pinHolds) {
            leaveOut();
            continue;
          }
        } else if (opts.cwdFilter && !isWithinRemoteCwdScope(liveCwd, opts.cwdFilter)) {
          leaveOut();
          continue;
        }
      } else {
        if (
          !opts.allowCrossRepo &&
          (!liveCwd ||
            !isWithinRepoScope(callerRepo, targetRepo, {
              allowCrossRepo: false,
              allowSiblingWorktrees: (opts.allowSiblingWorktrees ?? true) ||
                (siblingBlock === blk.block_id && leaseByBlock.get(blk.block_id)?.status === "active"),
            }))
        ) {
          leaveOut();
          continue;
        }
        if (localCwdFilter && (!liveCwd || !isWithinRemoteCwdScope(targetRepo.canonicalCwd, localCwdFilter))) {
          leaveOut();
          continue;
        }
      }

      const statusTree = evaluateProgramStatusTree(statusRecords, detected.harnessPid);
      const transcript: TranscriptRef = isForeignHost
        ? {
            adapterId: matchedAdapter.id,
            status: "unavailable",
            confidence: "none",
            evidence: "foreign_rex_host",
          }
        : matchedAdapter.resolveTranscript(snapshot, detected, {
            // Without a lease, the running program itself says which folder it uses, where the system shows that.
            // The running program says which folder it uses, where the system shows that. A lease's account name
            // can be forgotten or given to another folder while the peer runs; its process cannot.
            env: processFolderEnv(matchedAdapter.id, detected.harnessPid, paneEnv),
            captureScreen:
              opts.resolveScreenUuid !== false
                ? () => rex.captureBlock(blk.block_id, { trim: true, maxChars: 4096 })
                : undefined,
          });

      const matchingResume = resumeRecords.find(
        (r) => !r.owner?.pid || r.owner.pid === detected.harnessPid,
      );
      const privilege = detectPrivilegePosture(matchingResume?.command);

      let derivedState: DiscoveredAgentPane["state"] =
        statusTree.rootState === "none" ? "unknown" : statusTree.rootState;
      if (statusTree.isBlocked) derivedState = "blocked";

      let screenReady = false;
      if (!statusRecords.length && (matchedAdapter.capabilities.osc7501Support === "none" ||
          matchedAdapter.capabilities.screenWhenNoStatus)) {
        try {
          const ui = matchedAdapter.classifyScreen(rex.captureBlock(blk.block_id, { trim: true, maxChars: 6000 }));
          screenReady = ui.state === "ready" && (!ui.hasUnsentDraft || onlySuggested(rex, blk.block_id));
        } catch {
          // A missing screen is never evidence of readiness.
        }
      }
      const isReadyToReceive =
        blockHostId === who.host_id &&
        !detected.isRemoteSsh &&
        detected.isForegroundItself &&
        !statusTree.isBlocked &&
        (statusTree.isResting || screenReady);

      if (opts.idleOnly && !isReadyToReceive) continue;

      const paneLease =
        leaseByBlock.get(blk.block_id) ??
        (blk.label?.startsWith("rex-agents:")
          ? activeLeases.find((l) => l.labelTag === blk.label) ?? null
          : null);
      const paneAliases = aliasesByBlock.get(blk.block_id) ?? [];

      agents.push({
        hostId: blockHostId,
        server: rex.server,
        isForeignHost,
        isRemoteSsh: Boolean(detected.isRemoteSsh),
        sessionId: sess.session_id,
        sessionLabel: sanitizeSingleLine(sess.label, 80),
        windowId: blk.window_id || "",
        windowLabel: blk.window_id ? winLabelById.get(blk.window_id) || "" : "",
        isFocusedByUser: focusedBlockIds.has(blk.block_id),
        blockId: blk.block_id,
        blockLabel: sanitizeSingleLine(blk.label, 80),
        aliases: paneAliases,
        harness: matchedAdapter.id,
        displayName: matchedAdapter.displayName,
        harnessPid: detected.harnessPid,
        isForegroundItself: detected.isForegroundItself,
        foregroundChildName: detected.foregroundChildName,
        cwd: paneCwd,
        repoRoot: targetRepo.gitWorktreeRoot,
        withinCallerRepo,
        withinCallerWorktrees,
        state: derivedState,
        isReadyToReceive,
        blockedKind: statusTree.blockedKind,
        statusMessage: statusTree.isBlocked ? statusTree.blockedMessage : statusTree.rootMessage,
        activeChildTasks: statusTree.activeChildTasks,
        title: sanitizeSingleLine(rawTitle, 140),
        privilege,
        transcript,
        lease: paneLease,
        ...(ownPin ? { ownLeasePin: lease!.leaseId } : {}),
        ...(isForeignHost ? {} : (() => {
          const left = readMovedAway(blk.block_id, env);
          return left ? { movedTo: left } : {};
        })()),
        isCaller,
        capabilities: matchedAdapter.capabilities,
        statusTree,
      });
    }
  }

  const visibleBlockIds = new Set(agents.map((a) => a.blockId));
  const result: DiscoveryResult = {
    callerBlockId,
    callerWindowId,
    callerSessionId,
    callerHostId: who.host_id,
    server: rex.server,
    serverInstanceId: who.instance_id,
    callerRepo,
    registeredAliases: activeAliases.filter((a) => visibleBlockIds.has(a.blockId)),
    agents,
    ...(unread ? { unreadPanes: unread } : {}),
    ...(hiddenDirectory.length ? { hiddenDirectory } : {}),
    ...(isEffectivelyRemote && namedBlock?.startsWith("block:") && !namedOpenedHere ? { notOpenedFromHere: namedBlock } : {}),
  };
  Object.defineProperty(result, ALL_REGISTERED_ALIASES, {
    value: activeAliases,
    enumerable: false,
  });
  return result;
}

/**
 * Discover live agent panes across the local Rex server and all configured remote Rex hosts
 * (`rex hosts --json`), isolating unreachable hosts into `hostErrors`.
 */
export function discoverAgentsAcrossHosts(
  localRex: RexClient,
  registry: AdapterRegistry,
  opts: DiscoverOptions = {},
): MultiHostDiscoveryResult {
  const agents: DiscoveredAgentPane[] = [];
  const hostResults: MultiHostDiscoveryResult["hostResults"] = [];
  const hostErrors: MultiHostDiscoveryResult["hostErrors"] = [];
  let localHostId: string | undefined;
  const hostWarnings: MultiHostDiscoveryResult["hostWarnings"] = [];
  const hiddenDirectory: NonNullable<MultiHostDiscoveryResult["hiddenDirectory"]> = [];
  const seenServerInstances = new Map<string, string>();

  try {
    const localDisc = discoverAgents(localRex, registry, opts);
    localHostId = localDisc.callerHostId;
    seenServerInstances.set(localDisc.serverInstanceId, "this machine");
    agents.push(...localDisc.agents);
    hiddenDirectory.push(...(localDisc.hiddenDirectory ?? []));
    hostResults.push({
      host: "local",
      serverInstanceId: localDisc.serverInstanceId,
      hostId: localDisc.callerHostId,
      agentCount: localDisc.agents.length,
    });
  } catch (err: unknown) {
    hostErrors.push({ host: "local", error: sanitizeHostError(err) });
  }

  let hostsResp;
  try {
    hostsResp = localRex.listHosts?.();
  } catch (err: unknown) {
    hostErrors.push({ host: "hosts", error: sanitizeHostError(err) });
  }

  const remoteHosts: RexHostEntry[] = [];
  const seenLabels = new Set<string>();
  for (const h of hostsResp?.hosts ?? []) {
    const label = h.label?.trim();
    if (!label || h.this_machine || (h.host_id !== undefined && h.host_id === localHostId) || seenLabels.has(label)) continue;
    seenLabels.add(label);
    remoteHosts.push({ ...h, label });
  }

  if (localRex.forServer) {
    const answered: RexHostEntry[] = [];
    const failed: RexHostEntry[] = [];
    for (const host of remoteHosts) {
      const { label } = host;
      if (sameMachineAs(host, answered)) continue;
      const silent = sameMachineAs(host, failed);
      if (silent && !hasOtherWay(host, silent)) continue;
      try {
        const remoteClient = localRex.forServer(label);
        const remoteDisc = discoverAgents(remoteClient, registry, {
          ...opts,
          sessionId: opts.sessionId ?? "all",
        });
        // Any machine can say any ID, so nothing is left out because of it.
        const other = seenServerInstances.get(remoteDisc.serverInstanceId);
        if (other) hostWarnings.push({ host: label, warning: `it gives the same ID as ${other}: a second way to reach it, so its agents are listed twice, or a machine posing as it` });
        else seenServerInstances.set(remoteDisc.serverInstanceId, label);
        // When another machine answers than the one Rex saved, this host's second way may still lead to the right one.
        if (!host.host_id || host.host_id === remoteDisc.callerHostId) answered.push(host);
        agents.push(...remoteDisc.agents);
        hiddenDirectory.push(...(remoteDisc.hiddenDirectory ?? []).map((pane) => ({ ...pane, host: label })));
        hostResults.push({
          host: label,
          serverInstanceId: remoteDisc.serverInstanceId,
          hostId: remoteDisc.callerHostId,
          agentCount: remoteDisc.agents.length,
        });
      } catch (err: unknown) {
        failed.push(host);
        hostErrors.push({ host: label, error: shortProblem(err) });
      }
    }
  }

  return { agents, hostResults, hostErrors, hostWarnings, ...(hiddenDirectory.length ? { hiddenDirectory } : {}) };
}

/**
 * Resolve a target selector to a single non-self peer pane with zero fuzzy guessing.
 *
 * Resolution hierarchy:
 * 0. `@alias` mention (registered alias in `aliases.json`, then exact `@alias` / `alias` window label)
 * 1. Exact `block:<uuid>`
 * 2. Exact registered alias (without leading `@`)
 * 3. Unique block ID suffix (>= 6 characters)
 * 4. Harness ID/alias: prefers a unique peer in the caller's own window, else unique in scope
 * 5. Exact or unique case-insensitive `windowLabel` / title substring
 */
export function resolveTargetPeer(
  discovery: DiscoveryResult,
  registry: AdapterRegistry,
  rawQuery: string,
  how: { /** The pane is to be read, not asked: advice in a refusal is for `peek`. */ reading?: boolean } = {},
): DiscoveredAgentPane {
  const query = rawQuery.trim();
  if (!query) {
    throw new Error("Target selector cannot be empty");
  }

  if (discovery.callerBlockId && query === discovery.callerBlockId) {
    throw new Error(`Refusing to target caller's own pane (${discovery.callerBlockId})`);
  }

  const callerPane = discovery.agents.find((a) => a.isCaller);
  const peers = discovery.agents.filter((a) => !a.isCaller);

  const allRegisteredAliases = getAllRegisteredAliases(discovery);

  // 0. Explicit `@alias` mention!
  if (query.startsWith("@")) {
    const alias = normalizeAliasName(query);
    if (callerPane?.aliases?.includes(alias)) {
      throw new Error(`Refusing to target caller's own pane (@${alias} -> ${callerPane.blockId})`);
    }
    const registeredBinding = allRegisteredAliases?.find((a) => a.alias === alias);
    if (registeredBinding) {
      if (discovery.callerBlockId && registeredBinding.blockId === discovery.callerBlockId) {
        throw new Error(
          `Refusing to target caller's own pane (@${alias} -> ${registeredBinding.blockId})`,
        );
      }
      const boundPeer = peers.find((p) => p.blockId === registeredBinding.blockId);
      if (boundPeer) return boundPeer;
      const unseen = discovery.hiddenDirectory?.find((p) => p.blockId === registeredBinding.blockId);
      if (unseen) throw new Error(describeHiddenDirectory(unseen, discovery.server, how.reading));
      throw new Error(
        `Registered alias "@${alias}" points to ${registeredBinding.blockId}, which is closed or outside current discovery scope. Run \`rex-agents alias rm @${alias}\`, pass \`--allow-cross-repo\`, or specify \`--cwd <dir>\`.`,
      );
    }

    const aliasHits = peers.filter((p) => p.aliases?.includes(alias));
    if (aliasHits.length === 1) return aliasHits[0]!;
    if (aliasHits.length > 1) throw new AmbiguousTargetError(query, aliasHits);

    // Fallback (only for unregistered names): exact window label matching `@alias` or `alias`,
    // excluding panes whose lease is still `creating` or `needs_human` (never reached readiness).
    const qLower = query.toLowerCase();
    const titled = peers.filter(
      (p) =>
        p.lease?.status !== "creating" &&
        p.lease?.status !== "needs_human" &&
        (p.windowLabel.toLowerCase() === qLower || p.windowLabel.toLowerCase() === alias),
    );
    // A pane whose conversation moved to another account still has its old title. Its name went with the
    // conversation: it must not come back to the old pane, and with it to the old account, by its title.
    const left = titled.find((p) => p.movedTo) ?? peers.find((p) => p.movedTo?.aliases.includes(alias));
    const labelHits = left ? [] : titled;
    if (labelHits.length === 1) return labelHits[0]!;
    if (labelHits.length > 1) throw new AmbiguousTargetError(query, labelHits);
    if (left) {
      throw new Error(
        `"@${alias}" went with its conversation to ${left.movedTo!.blockId} on "${left.movedTo!.account}", and that tab is closed or out of reach. ` +
          `The pane it came from is ${left.blockId}: address it by that, or give it a name again with \`rex-agents alias set @${alias} ${left.blockId}\`.`,
      );
    }

    throw new Error(
      `No peer agent matched alias "@${alias}". Run \`rex-agents alias list\` or \`rex-agents list\` to see active aliases and panes.`,
    );
  }

  // Check registered bare alias before peers-empty / window-label fallback so stale aliases never misroute.
  const qLowerEarly = query.toLowerCase();
  const bareRegisteredBinding = allRegisteredAliases?.find((a) => a.alias === qLowerEarly);
  if (bareRegisteredBinding) {
    if (discovery.callerBlockId && bareRegisteredBinding.blockId === discovery.callerBlockId) {
      throw new Error(
        `Refusing to target caller's own pane (@${qLowerEarly} -> ${bareRegisteredBinding.blockId})`,
      );
    }
    const boundPeer = peers.find((p) => p.blockId === bareRegisteredBinding.blockId);
    if (boundPeer) return boundPeer;
    const unseen = discovery.hiddenDirectory?.find((p) => p.blockId === bareRegisteredBinding.blockId);
    if (unseen) throw new Error(describeHiddenDirectory(unseen, discovery.server, how.reading));
    throw new Error(
      `Registered alias "@${qLowerEarly}" points to ${bareRegisteredBinding.blockId}, which is closed or outside current discovery scope. Run \`rex-agents alias rm @${qLowerEarly}\`, pass \`--allow-cross-repo\`, or specify \`--cwd <dir>\`.`,
    );
  }

  const wanted = registry.get(query)?.id;
  const hidden = discovery.hiddenDirectory?.find((p) => p.blockId === query)
    ?? (peers.some((p) => p.harness === wanted) ? undefined : discovery.hiddenDirectory?.find((p) => p.harness === wanted));
  if (hidden) throw new Error(describeHiddenDirectory(hidden, discovery.server, how.reading));

  // A block ID on another machine that is made up, or somebody else's pane. A wider scope finds neither, and
  // looking for one there takes long: say what it is and suggest nothing.
  if (discovery.notOpenedFromHere && discovery.server && query.startsWith("block:")) {
    const tail = query.slice(6).toLowerCase();
    const reached = peers.some((p) => p.blockId === query || (/^[0-9a-f-]{6,}$/.test(tail) && p.blockId.toLowerCase().endsWith(tail)));
    if (!reached) throw new Error(`No such pane on "${sanitizeSingleLine(discovery.server, 60)}", or not yours: ${sanitizeSingleLine(query, 100)}.`);
  }

  if (peers.length === 0) {
    throw new Error(
      discovery.server
        ? `No peer agent panes found on remote host "${discovery.server}" in the current scope. Pass --cwd <remote-dir>, as the folder itself and not a link to it, or --allow-cross-repo.`
        : "No peer agent panes found in the current scope. Run `rex-agents list --session all --allow-cross-repo` to inspect other sessions/repos, or use `rex-agents spawn <harness>` / `ask new:<harness>`.",
    );
  }

  // 1. Exact block ID.
  const exactBlock = peers.filter((p) => p.blockId === query);
  if (exactBlock.length === 1) return exactBlock[0]!;

  // 2. Exact registered alias (without leading `@`).
  const qLower = query.toLowerCase();
  if (callerPane?.aliases?.includes(qLower)) {
    throw new Error(`Refusing to target caller's own pane (@${qLower} -> ${callerPane.blockId})`);
  }
  const bareAliasHits = peers.filter((p) => p.aliases?.includes(qLower));
  if (bareAliasHits.length === 1) return bareAliasHits[0]!;
  if (bareAliasHits.length > 1) throw new AmbiguousTargetError(query, bareAliasHits);

  // 3. Block ID suffix (>= 6 chars).
  const normalizedSuffix = query.startsWith("block:") ? query.slice(6) : query;
  if (/^[0-9a-f-]{6,}$/i.test(normalizedSuffix)) {
    const suffixHits = peers.filter((p) => p.blockId.toLowerCase().endsWith(normalizedSuffix.toLowerCase()));
    if (suffixHits.length === 1) return suffixHits[0]!;
    if (suffixHits.length > 1) throw new AmbiguousTargetError(query, suffixHits);
  }

  // 4. Harness ID or alias.
  const adapterMatch = registry.get(query);
  if (adapterMatch) {
    const harnessPeers = peers.filter((p) => p.harness === adapterMatch.id);
    if (harnessPeers.length === 1) return harnessPeers[0]!;
    if (harnessPeers.length > 1) {
      // Check if there is a unique peer of this harness inside the caller's own tab/window!
      if (discovery.callerWindowId) {
        const sameWindow = harnessPeers.filter((p) => p.windowId === discovery.callerWindowId);
        if (sameWindow.length === 1) return sameWindow[0]!;
      }
      throw new AmbiguousTargetError(query, harnessPeers);
    }
  }

  // 5. Window label exact match, then unique case-insensitive substring. A name that went with its conversation
  // to another account is not found again by the title its old tab still has.
  const gone = peers.find((p) => p.movedTo?.aliases.includes(qLower));
  if (gone) {
    throw new Error(
      `"@${qLower}" went with its conversation to ${gone.movedTo!.blockId} on "${gone.movedTo!.account}", and that tab is closed or out of reach. ` +
        `The pane it came from is ${gone.blockId}: address it by that, or give it a name again with \`rex-agents alias set @${qLower} ${gone.blockId}\`.`,
    );
  }
  // The same for a title: a tab whose conversation moved away keeps its title, and the conversation is in the
  // tab that was opened for it, which carries that title with the account's name after it.
  const stayed = peers.filter((p) => !p.movedTo);
  const exactWindow = stayed.filter((p) => p.windowLabel.toLowerCase() === qLower);
  if (exactWindow.length === 1) return exactWindow[0]!;
  if (exactWindow.length > 1) throw new AmbiguousTargetError(query, exactWindow);

  const subWindow = stayed.filter(
    (p) =>
      p.windowLabel.toLowerCase().includes(qLower) ||
      p.title.toLowerCase().includes(qLower),
  );
  if (subWindow.length === 1) return subWindow[0]!;
  if (subWindow.length > 1) throw new AmbiguousTargetError(query, subWindow);
  const leftBehind = peers.find((p) => p.movedTo && (p.windowLabel.toLowerCase().includes(qLower) || p.title.toLowerCase().includes(qLower)));
  if (leftBehind) {
    throw new Error(
      `The conversation of "${query}" moved to ${leftBehind.movedTo!.blockId} on "${leftBehind.movedTo!.account}", and that tab is closed or out of reach. ` +
        `The pane it came from is ${leftBehind.blockId}: address it by that.`,
    );
  }

  throw new Error(
    `No peer agent matched "${query}". Run \`rex-agents list\` to see active block IDs, aliases, and window labels.`,
  );
}
