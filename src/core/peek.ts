import type { AdapterRegistry } from "../adapters/registry.js";
import type { NormalizedTurn } from "../adapters/types.js";
import { isRexClientSameAsLocal, type RexClient } from "../rex/client.js";
import { frameUntrustedPeerOutput, redactSecrets, stripTerminalControls } from "../security/redact.js";
import { discoverAgents, resolveTargetPeer } from "./discovery.js";
import { onlySuggested } from "./faint.js";

export interface PeekOptions {
  target: string;
  maxTurns?: number;
  searchRegex?: string;
  cwdFilter?: string;
  allowCrossRepo?: boolean;
  allowScreenFallback?: boolean;
  redact?: boolean;
  sessionId?: string | "all";
  env?: NodeJS.ProcessEnv;
}

export interface PeekResult {
  blockId: string;
  server?: string;
  aliases?: string[];
  harness: string;
  windowLabel: string;
  cwd: string;
  state: string;
  transcriptStatus?: "pending_first_turn" | "ready";
  /** Somebody typed in the pane's editor and has not sent it. A question to the pane is refused while it stands there. */
  unsentDraft?: boolean;
  transcriptConfidence: "exact" | "inferred" | "none";
  fidelity: "structured_transcript" | "screen_advisory";
  verified: boolean;
  turns: NormalizedTurn[];
  framedOutput: string;
}

/**
 * Zero-contention read-only inspection of a peer agent's recent turns.
 * Never sends keystrokes or touches the peer's terminal input buffer.
 */
export function peekPeer(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: PeekOptions,
): PeekResult {
  const discovery = discoverAgents(rex, registry, {
    namedBlock: opts.target,
    // A pane rex-agents opened here can be read where this machine hides its folder: the lease says where it was opened.
    ownNamedLease: !opts.allowCrossRepo,
    sessionId: opts.sessionId ?? "all",
    cwdFilter: opts.cwdFilter,
    allowCrossRepo: opts.allowCrossRepo ?? false,
    allowSiblingWorktrees: true,
    includeSelf: true,
    resolveScreenUuid: true,
    env: opts.env,
  });

  const peer = resolveTargetPeer(discovery, registry, opts.target, { reading: true });
  if (peer.hostId !== discovery.callerHostId) {
    throw new Error(
      `Target ${peer.blockId} belongs to foreign Rex host "${peer.hostId}", not the selected server host "${discovery.callerHostId}"; pass --host for that block's host explicitly.`,
    );
  }
  const adapter = registry.get(peer.harness);
  if (!adapter) {
    throw new Error(`Unknown harness adapter "${peer.harness}"`);
  }

  const maxTurns = Math.max(1, Math.min(opts.maxTurns ?? 6, 50));
  const doRedact = opts.redact !== false;
  const searchRe = opts.searchRegex ? new RegExp(opts.searchRegex, "i") : null;

  const pending = peer.transcript.status === "pending_first_turn" &&
    peer.transcript.confidence === "exact" && Boolean(peer.transcript.sessionId);
  if (pending || (peer.transcript.status === "ready" && peer.transcript.confidence !== "none")) {
    let turns = pending ? [] : adapter.readTranscript(peer.transcript, { maxTurns: searchRe ? 200 : maxTurns }).turns;
    if (searchRe) {
      turns = turns.filter((t) => searchRe.test(t.text)).slice(-maxTurns);
    }

    const cleanedTurns: NormalizedTurn[] = turns.map((t) => {
      const stripped = stripTerminalControls(t.text);
      return {
        ...t,
        text: doRedact ? redactSecrets(stripped) : stripped,
      };
    });

    // What is typed and not sent is in no conversation yet. Its words stay where they are: only that it is there.
    let unsentDraft = false;
    try {
      unsentDraft = adapter.classifyScreen(rex.captureBlock(peer.blockId, { trim: true, maxChars: 4000 })).hasUnsentDraft && !onlySuggested(rex, peer.blockId);
    } catch {
      // The conversation is what was asked for. A screen that can't be read takes nothing from it.
    }
    const formatted = cleanedTurns
      .map((t) => `[#${t.index} ${t.role.toUpperCase()}${t.timestamp ? ` @ ${t.timestamp}` : ""}]\n${t.text}`)
      .join("\n\n---\n\n");

    return {
      blockId: peer.blockId,
      server: peer.server,
      aliases: peer.aliases,
      harness: peer.harness,
      windowLabel: peer.windowLabel,
      cwd: peer.cwd,
      state: peer.state,
      transcriptStatus: pending ? "pending_first_turn" : "ready",
      ...(unsentDraft ? { unsentDraft } : {}),
      transcriptConfidence: peer.transcript.confidence,
      fidelity: "structured_transcript",
      verified: peer.transcript.confidence === "exact",
      turns: cleanedTurns,
      framedOutput: frameUntrustedPeerOutput({
        harness: peer.harness,
        blockId: peer.blockId,
        cwd: peer.cwd,
        fidelity: "structured_transcript",
        content: pending
          ? unsentDraft
            ? "No conversation yet. Something is typed in its editor and not sent: a question to this pane is refused until that is sent or cleared."
            : "No conversation yet. Waiting for the first turn."
          : formatted || "(no matching turns)",
        redact: doRedact,
      }),
    };
  }

  const isEffectivelyRemote = Boolean(rex.server) && !isRexClientSameAsLocal(rex);
  const allowScreen = opts.allowScreenFallback ?? isEffectivelyRemote;
  if (!allowScreen) {
    throw new Error(
      `Structured transcript is unavailable for ${peer.blockId} (${peer.harness}: ${peer.transcript.evidence}). ` +
        `Pass --allow-screen to read an advisory terminal viewport excerpt.`,
    );
  }

  const rawScreen = rex.captureBlock(peer.blockId, { trim: true, maxChars: 12_000 });
  const lines = stripTerminalControls(rawScreen).split(/\r?\n/);
  const filtered = searchRe ? lines.filter((l) => searchRe.test(l)) : lines.slice(-80);
  const excerpt = doRedact ? redactSecrets(filtered.join("\n")) : filtered.join("\n");

  return {
    blockId: peer.blockId,
    server: peer.server,
    aliases: peer.aliases,
    harness: peer.harness,
    windowLabel: peer.windowLabel,
    cwd: peer.cwd,
    state: peer.state,
    transcriptConfidence: "none",
    fidelity: "screen_advisory",
    verified: false,
    turns: [{ index: 0, role: "assistant", text: excerpt }],
    framedOutput: frameUntrustedPeerOutput({
      harness: peer.harness,
      blockId: peer.blockId,
      cwd: peer.cwd,
      fidelity: "screen_advisory",
      content: excerpt || "(empty screen)",
      redact: doRedact,
    }),
  };
}
