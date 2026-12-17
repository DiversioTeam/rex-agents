import type { AdapterRegistry } from "../adapters/registry.js";
import { isShellProcessName } from "../adapters/helpers.js";
import type { BlockInspectionSnapshot, HarnessCapabilities, TranscriptRef } from "../adapters/types.js";
import type { RexClient } from "../rex/client.js";
import { evaluateProgramStatusTree, type EvaluatedStatusTree } from "../rex/osc.js";
import { listActiveLeases, readPaneRegistration, type PaneLease } from "../rex/state.js";
import {
  detectPrivilegePosture,
  isWithinRepoScope,
  resolveRepoScope,
  type PrivilegePosture,
  type RepoScopeIdentity,
} from "../security/policy.js";
import { sanitizeSingleLine } from "../security/redact.js";

export interface DiscoveredAgentPane {
  hostId: string;
  isForeignHost: boolean;
  isRemoteSsh: boolean;
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  windowLabel: string;
  isFocusedByUser: boolean;
  blockId: string;
  blockLabel: string;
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
  transcript: TranscriptRef;
  lease: PaneLease | null;
  isCaller: boolean;
  capabilities: HarnessCapabilities;
  statusTree: EvaluatedStatusTree;
}

export interface DiscoveryResult {
  callerBlockId: string | null;
  callerWindowId: string | null;
  callerSessionId: string | null;
  callerHostId: string;
  serverInstanceId: string;
  callerRepo: RepoScopeIdentity;
  agents: DiscoveredAgentPane[];
}

export interface DiscoverOptions {
  sessionId?: string | "all";
  harnessFilter?: string;
  cwdFilter?: string;
  idleOnly?: boolean;
  allowCrossRepo?: boolean;
  allowSiblingWorktrees?: boolean;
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
  const who = rex.whoami();
  const callerBlockId = env.REX_BLOCK?.trim() || who.block_id || null;
  const callerSessionId = who.session_id || null;
  const callerWindowId = who.window_id || null;
  const callerRepo = resolveRepoScope(opts.cwdFilter || process.cwd());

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

  const agents: DiscoveredAgentPane[] = [];

  for (const sess of targetSessions) {
    let activeWinId: string | undefined;
    const focusedBlockIds = new Set<string>();
    const winLabelById = new Map<string, string>();

    try {
      const inspected = rex.inspectSession(sess.session_id);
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

    for (const blk of rex.listBlocks(sess.session_id)) {
      if (blk.creator_name && !blk.creator_name.includes("terminal")) continue;
      const blockHostId = blk.host_id || who.host_id;
      const isForeignHost = blockHostId !== who.host_id;

      let proc;
      let statusRecords;
      let resumeRecords;
      let rawTitle = "";
      try {
        proc = rex.getBlockProcess(blk.block_id);
        statusRecords = rex.getBlockProgramStatus(blk.block_id);
        resumeRecords = rex.getBlockResumeRecords(blk.block_id);
        rawTitle = rex.getBlockTitle(blk.block_id);
      } catch {
        continue;
      }

      // Skip plain idle login shells.
      if (
        proc.foreground &&
        isShellProcessName(proc.foreground.name) &&
        (!proc.ancestors || proc.ancestors.every((a) => isShellProcessName(a.name)))
      ) {
        continue;
      }

      const registration = isForeignHost ? null : readPaneRegistration(blk.block_id, undefined, env);
      const snapshot: BlockInspectionSnapshot = {
        blockId: blk.block_id,
        hostId: blockHostId,
        windowLabel: blk.window_id ? winLabelById.get(blk.window_id) : undefined,
        title: rawTitle,
        process: proc,
        statusRecords,
        resumeRecords,
        registration,
      };

      let matchedAdapter = undefined;
      let detected = null;
      for (const adapter of registry.list()) {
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

      const paneCwd =
        proc.foreground?.cwd ||
        proc.ancestors?.find((a) => a.pid === detected.harnessPid)?.cwd ||
        resumeRecords.find((r) => r.cwd)?.cwd ||
        "";
      const targetRepo = isForeignHost || !paneCwd
        ? { canonicalCwd: paneCwd, gitWorktreeRoot: null, gitCommonDir: null }
        : resolveRepoScope(paneCwd);

      const withinCallerRepo =
        !isForeignHost &&
        Boolean(paneCwd) &&
        isWithinRepoScope(callerRepo, targetRepo, { allowCrossRepo: false, allowSiblingWorktrees: false });
      const withinCallerWorktrees =
        !isForeignHost &&
        Boolean(paneCwd) &&
        isWithinRepoScope(callerRepo, targetRepo, { allowCrossRepo: false, allowSiblingWorktrees: true });

      if (
        !opts.allowCrossRepo &&
        !isWithinRepoScope(callerRepo, targetRepo, {
          allowCrossRepo: false,
          allowSiblingWorktrees: opts.allowSiblingWorktrees ?? true,
        })
      ) {
        continue;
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
            env,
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

      const isReadyToReceive =
        !isForeignHost &&
        !detected.isRemoteSsh &&
        detected.isForegroundItself &&
        !statusTree.isBlocked &&
        (statusTree.isResting ||
          (matchedAdapter.capabilities.osc7501Support === "none" && derivedState === "unknown"));

      if (opts.idleOnly && !isReadyToReceive) continue;

      const lease =
        leaseByBlock.get(blk.block_id) ??
        (blk.label?.startsWith("rex-agents:")
          ? activeLeases.find((l) => l.labelTag === blk.label) ?? null
          : null);

      agents.push({
        hostId: blockHostId,
        isForeignHost,
        isRemoteSsh: Boolean(detected.isRemoteSsh),
        sessionId: sess.session_id,
        sessionLabel: sanitizeSingleLine(sess.label, 80),
        windowId: blk.window_id || "",
        windowLabel: blk.window_id ? winLabelById.get(blk.window_id) || "" : "",
        isFocusedByUser: focusedBlockIds.has(blk.block_id),
        blockId: blk.block_id,
        blockLabel: sanitizeSingleLine(blk.label, 80),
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
        lease,
        isCaller,
        capabilities: matchedAdapter.capabilities,
        statusTree,
      });
    }
  }

  return {
    callerBlockId,
    callerWindowId,
    callerSessionId,
    callerHostId: who.host_id,
    serverInstanceId: who.instance_id,
    callerRepo,
    agents,
  };
}

/**
 * Resolve a target selector to a single non-self peer pane with zero fuzzy guessing.
 *
 * Resolution hierarchy:
 * 1. Exact `block:<uuid>`
 * 2. Unique block ID suffix (>= 6 characters)
 * 3. Exact or unique case-insensitive `windowLabel` substring
 * 4. Harness ID/alias: prefers a unique peer in the caller's own window, else unique in scope
 */
export function resolveTargetPeer(
  discovery: DiscoveryResult,
  registry: AdapterRegistry,
  rawQuery: string,
): DiscoveredAgentPane {
  const query = rawQuery.trim();
  if (!query) {
    throw new Error("Target selector cannot be empty");
  }

  if (discovery.callerBlockId && query === discovery.callerBlockId) {
    throw new Error(`Refusing to target caller's own pane (${discovery.callerBlockId})`);
  }

  const peers = discovery.agents.filter((a) => !a.isCaller);
  if (peers.length === 0) {
    throw new Error(
      "No peer agent panes found in the current scope. Run `rex-agents list --session all --allow-cross-repo` to inspect other sessions/repos, or use `rex-agents spawn <harness>` / `ask new:<harness>`.",
    );
  }

  // 1. Exact block ID.
  const exactBlock = peers.filter((p) => p.blockId === query);
  if (exactBlock.length === 1) return exactBlock[0]!;

  // 2. Block ID suffix (>= 6 chars).
  const normalizedSuffix = query.startsWith("block:") ? query.slice(6) : query;
  if (/^[0-9a-f-]{6,}$/i.test(normalizedSuffix)) {
    const suffixHits = peers.filter((p) => p.blockId.toLowerCase().endsWith(normalizedSuffix.toLowerCase()));
    if (suffixHits.length === 1) return suffixHits[0]!;
    if (suffixHits.length > 1) throw new AmbiguousTargetError(query, suffixHits);
  }

  // 3. Harness ID or alias.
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

  // 4. Window label exact match, then unique case-insensitive substring.
  const qLower = query.toLowerCase();
  const exactWindow = peers.filter((p) => p.windowLabel.toLowerCase() === qLower);
  if (exactWindow.length === 1) return exactWindow[0]!;
  if (exactWindow.length > 1) throw new AmbiguousTargetError(query, exactWindow);

  const subWindow = peers.filter(
    (p) =>
      p.windowLabel.toLowerCase().includes(qLower) ||
      p.title.toLowerCase().includes(qLower),
  );
  if (subWindow.length === 1) return subWindow[0]!;
  if (subWindow.length > 1) throw new AmbiguousTargetError(query, subWindow);

  throw new Error(
    `No peer agent matched "${query}". Run \`rex-agents list\` to see active block IDs and window labels.`,
  );
}
