import { decideLaunch } from "./accounts.js";
import { requirePrompt } from "./prompt.js";
import { checkEffort } from "../adapters/helpers.js";
import { randomBytes } from "node:crypto";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { PermissionProfile, SubagentPolicy } from "../adapters/types.js";
import { isRexClientSameAsLocal, type RexClient } from "../rex/client.js";
import { safeRealpath } from "../security/policy.js";
import { askPeer, assertMayAsk } from "./ask.js";
import {
  assertWithinLaunchScope,
  checkedWriteDir,
  closeCommandFor,
  closeLeasedPanes,
  firstQuestionScope,
  folderOnHost,
  formatSanitizedError,
  openPeerPaneInRex,
  runHeadlessPeer,
  waitForOpenedPeerPane,
  type OpenedPeerPane,
} from "./spawn.js";

function formatWorkerError(err: unknown, doRedact: boolean): string {
  return formatSanitizedError(err, doRedact);
}

export interface FanoutOptions {
  effort?: string;
  writeDir?: string;
  /** Start every peer on this named account. Nothing starts unless every harness has it and its sign-in is the recorded one. */
  account?: string;
  /** Start in the account's folder as it is, whoever is signed in there. */
  asIs?: boolean;
  harnesses: readonly string[];
  prompt: string;
  mode?: "pane" | "headless";
  cwd?: string;
  permissionProfile?: PermissionProfile;
  subagents?: SubagentPolicy;
  keepPanes?: boolean;
  allowCrossRepo?: boolean;
  timeoutMs?: number;
  redact?: boolean;
  onProgress?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface FanoutPeerOutcome {
  sessionId?: string;
  harness: string;
  mode: "pane" | "headless";
  ok: boolean;
  status: string;
  blockId?: string;
  durationMs: number;
  permissionProfile: PermissionProfile;
  readOnlyEnforced: boolean;
  dangerousModeApplied: boolean;
  dangerousFlagsUsed: readonly string[];
  replyMarkdown: string;
  framedReply: string;
  error?: string;
  /** For a peer that did not finish and whose pane was left open: the command that closes it. */
  closeCommand?: string;
}

export interface FanoutResult {
  effort?: string;
  writeDir?: string;
  fanoutId: string;
  mode: "pane" | "headless";
  permissionProfile: PermissionProfile;
  windowId?: string;
  keptPanes: string[];
  closedPanes: string[];
  cleanupWarning?: string;
  advisory?: string;
  results: FanoutPeerOutcome[];
}

/**
 * Consult multiple harnesses in parallel and return structured per-harness outcomes.
 *
 * - Default `mode: "pane"`: creates ONE dedicated unfocused Rex tab (`--focus=false`),
 *   tiles the requested harnesses inside it so the caller's tab layout is untouched,
 *   asks all peers concurrently, and auto-closes clean panes unless `--keep` is set.
 * - `mode: "headless"`: runs isolated detached headless processes concurrently.
 */
export async function fanoutPeers(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: FanoutOptions,
): Promise<FanoutResult> {
  requirePrompt(opts.prompt);
  const env = opts.env ?? process.env;
  const fanoutId = randomBytes(4).toString("hex");
  const mode = opts.mode ?? "pane";
  if (mode === "headless" && Boolean(rex?.server)) {
    throw new Error(
      `Cannot combine host "${rex.server}" with mode="headless"; headless runs locally. Use mode="pane" for remote hosts or pass a local RexClient.`,
    );
  }
  const isRemoteServer = mode === "pane" && Boolean(rex?.server);
  const isEffectivelyRemote = isRemoteServer && !isRexClientSameAsLocal(rex);
  let targetCwd: string;
  if (isEffectivelyRemote) {
    const rawRemoteCwd = opts.cwd?.trim();
    if (rawRemoteCwd && rawRemoteCwd !== "." && !rawRemoteCwd.startsWith("/")) {
      throw new Error(
        `Invalid remote --cwd "${opts.cwd}": explicit remote working directories must be absolute POSIX paths (e.g. /srv/project) so harnesses do not resolve relative paths twice.`,
      );
    }
    targetCwd = rawRemoteCwd || ".";
  } else {
    targetCwd = safeRealpath(opts.cwd || process.cwd());
  }
  const permissionProfile: PermissionProfile = opts.permissionProfile ?? (opts.writeDir !== undefined ? "default" : "read-only");
  const subagents: SubagentPolicy = opts.subagents ?? "allow";
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const emitProgress = (msg: string): void => {
    try {
      opts.onProgress?.(msg);
    } catch {
      // Never let a progress listener abort fanout execution.
    }
  };

  if (opts.harnesses.length === 0) {
    throw new Error("fanout requires at least one harness (e.g. --harnesses claude,codex,agy)");
  }
  if (opts.writeDir !== undefined && opts.harnesses.length !== 1) {
    throw new Error("--write-dir requires one local Pi launch per output directory.");
  }
  let writeDir: string | undefined;
  for (const h of opts.harnesses) {
    const ad = registry.get(h);
    if (!ad) {
      throw new Error(`Unknown harness "${h}" in fanout`);
    }
    if (mode === "pane" && !ad.capabilities.interactiveTui) {
      throw new Error(`${ad.id} only supports --headless execution`);
    }
    writeDir = checkedWriteDir(ad, { ...opts, permissionProfile, subagentPolicy: subagents }, isRemoteServer);
    checkEffort(ad, opts.effort);
    // Every sign-in is checked before the first peer starts: one wrong folder stops all of them. Also the
    // account the caller's shell is on, when none was named.
    if (opts.account || !isEffectivelyRemote) {
      const decision = decideLaunch(ad.id, { account: opts.account, how: mode === "headless" ? "headless" : "pane", asIs: opts.asIs, cwd: opts.cwd || process.cwd() }, env);
      if (decision.kind === "refused") throw new Error(decision.reason);
    }
    if (!isEffectivelyRemote) {
      const bin = ad.resolveBinary(env);
      if (!bin) {
        throw new Error(`Harness "${ad.id}" (${ad.displayName}) is not installed on this machine`);
      }
    }
    if (mode === "headless" && !ad.buildHeadlessExec) {
      throw new Error(`Harness "${ad.id}" (${ad.displayName}) does not support --headless execution`);
    }
    if (permissionProfile === "dangerous" && !ad.capabilities.dangerousMode?.supported) {
      throw new Error(
        `Harness "${ad.id}" (${ad.displayName}) does not declare support for --dangerous mode.`,
      );
    }
  }
  if (!isEffectivelyRemote) {
    assertWithinLaunchScope(
      targetCwd,
      opts.harnesses.join(","),
      opts.allowCrossRepo,
      mode === "headless" ? "run headless" : "spawn",
    );
  }

  if (mode === "headless") {
    emitProgress(`launching ${opts.harnesses.length} headless peer(s): ${opts.harnesses.join(", ")}`);
    const runs = await Promise.all(
      opts.harnesses.map(async (h): Promise<FanoutPeerOutcome> => {
        const t0 = Date.now();
        try {
          const res = await runHeadlessPeer(registry, {
            harness: h,
            cwd: targetCwd,
            effort: opts.effort,
            writeDir,
            account: opts.account,
            asIs: opts.asIs,
            prompt: opts.prompt,
            permissionProfile,
            subagentPolicy: subagents,
            allowCrossRepo: opts.allowCrossRepo,
            timeoutMs,
            redact: opts.redact,
            env,
          });
          emitProgress(
            `${res.harness} ${res.ok ? "completed" : "failed"} (${(res.durationMs / 1000).toFixed(1)}s)` +
              (!res.ok && res.error ? `: ${res.error.split(/\r?\n/, 1)[0]}` : ""),
          );
          return {
            harness: res.harness,
            sessionId: res.sessionId,
            mode: "headless",
            ok: res.ok,
            status: res.ok ? "completed" : "failed",
            durationMs: res.durationMs,
            permissionProfile: res.permissionProfile,
            readOnlyEnforced: res.readOnlyEnforced,
            dangerousModeApplied: res.dangerousModeApplied,
            dangerousFlagsUsed: res.dangerousFlagsUsed,
            replyMarkdown: res.replyMarkdown,
            framedReply: res.framedReply,
            error: res.error,
          };
        } catch (err: unknown) {
          const errMsg = formatWorkerError(err, opts.redact !== false);
          emitProgress(`${h} failed (${((Date.now() - t0) / 1000).toFixed(1)}s): ${errMsg.split(/\r?\n/, 1)[0]}`);
          return {
            harness: h,
            mode: "headless",
            ok: false,
            status: "failed",
            durationMs: Date.now() - t0,
            permissionProfile,
            readOnlyEnforced: false,
            dangerousModeApplied: false,
            dangerousFlagsUsed: [],
            replyMarkdown: "",
            framedReply: "",
            error: errMsg,
          };
        }
      }),
    );

    return {
      fanoutId,
      effort: opts.effort,
      writeDir,
      mode: "headless",
      permissionProfile,
      keptPanes: [],
      closedPanes: [],
      results: runs,
    };
  }

  assertMayAsk(env);
  // One look for all of them: every pane opens in the same folder there, and a missing one is refused once.
  if (isEffectivelyRemote) targetCwd = await folderOnHost(rex, targetCwd, env);
  const launchAdvisory = permissionProfile === "default" && opts.harnesses.length >= 2
    ? "Interactive write-capable fanout may pause on a permission prompt. Inspect the panes for pending requests."
    : undefined;
  if (launchAdvisory) emitProgress(launchAdvisory);

  // `mode === "pane"`: Open the dedicated unfocused window + tiled splits immediately,
  // then boot-wait and ask all peers concurrently so a slow or dialog-blocked sibling
  // never delays faster peers.
  const openedEntries: Array<{
    harness: string;
    opened?: OpenedPeerPane;
    spawnOpts?: Parameters<typeof waitForOpenedPeerPane>[3];
    openError?: string;
  }> = [];

  let sharedWindowId: string | undefined;
  let firstBlockId: string | undefined;
  let secondBlockId: string | undefined;

  for (let idx = 0; idx < opts.harnesses.length; idx++) {
    const h = opts.harnesses[idx]!;
    try {
      const placement =
        idx === 0 || !firstBlockId
          ? ({
              kind: "window",
              name: `rex-fanout:${fanoutId}`,
            } as const)
          : idx === 1
            ? ({
                kind: "split",
                anchorBlockId: firstBlockId,
                direction: "right",
                ratio: opts.harnesses.length === 3 ? 66 : 50,
              } as const)
            : idx === 2 && opts.harnesses.length === 3 && secondBlockId
              ? ({
                  kind: "split",
                  anchorBlockId: secondBlockId,
                  direction: "right",
                  ratio: 50,
                } as const)
              : idx === 2
                ? ({
                    kind: "split",
                    anchorBlockId: firstBlockId,
                    direction: "below",
                    ratio: 50,
                  } as const)
                : ({
                    kind: "split",
                    anchorBlockId: secondBlockId ?? firstBlockId,
                    direction: "below",
                    ratio: 50,
                  } as const);

      const spawnOpts = {
        harness: h,
        cwd: targetCwd,
        placement,
        effort: opts.effort,
        writeDir,
        account: opts.account,
        asIs: opts.asIs,
        permissionProfile,
        subagentPolicy: subagents,
        ephemeral: !opts.keepPanes,
        focus: false,
        allowCrossRepo: opts.allowCrossRepo,
        willAsk: true,
        cwdLookedUp: isEffectivelyRemote,
        env,
      };
      const opened = await openPeerPaneInRex(rex, registry, spawnOpts);

      if (!firstBlockId) {
        sharedWindowId = opened.windowId;
        firstBlockId = opened.blockId;
      } else if (!secondBlockId) {
        secondBlockId = opened.blockId;
      }

      emitProgress(`${opened.adapter.id} pane opened (${opened.blockId})`);
      openedEntries.push({
        harness: opened.adapter.id,
        opened,
        spawnOpts,
      });
    } catch (err: unknown) {
      const errMsg = formatWorkerError(err, opts.redact !== false);
      emitProgress(`${h} spawn_failed: ${errMsg.split(/\r?\n/, 1)[0]}`);
      openedEntries.push({
        harness: h,
        openError: errMsg,
      });
    }
  }

  // Wait for readiness and ask each pane concurrently!
  const results = await Promise.all(
    openedEntries.map(async (entry): Promise<FanoutPeerOutcome> => {
      const t0 = Date.now();
      if (!entry.opened || !entry.spawnOpts || entry.openError) {
        return {
          harness: entry.harness,
          mode: "pane",
          ok: false,
          status: "spawn_failed",
          durationMs: Date.now() - t0,
          permissionProfile,
          readOnlyEnforced: false,
          dangerousModeApplied: false,
          dangerousFlagsUsed: [],
          replyMarkdown: "",
          framedReply: "",
          error: entry.openError || "Failed to spawn pane",
        };
      }

      let sp;
      try {
        sp = await waitForOpenedPeerPane(rex, registry, entry.opened, entry.spawnOpts);
      } catch (err: unknown) {
        const errMsg = formatWorkerError(err, opts.redact !== false);
        emitProgress(
          `${entry.harness} spawn_failed (${((Date.now() - t0) / 1000).toFixed(1)}s): ${errMsg.split(/\r?\n/, 1)[0]}`,
        );
        return {
          harness: entry.harness,
          mode: "pane",
          ok: false,
          status: "spawn_failed",
          blockId: entry.opened.blockId,
          durationMs: Date.now() - t0,
          permissionProfile,
          readOnlyEnforced: entry.opened.plan.readOnlyEnforced,
          dangerousModeApplied: entry.opened.plan.dangerousModeApplied ?? false,
          dangerousFlagsUsed: entry.opened.plan.dangerousFlagsUsed ?? [],
          replyMarkdown: "",
          framedReply: "",
          error: errMsg,
        };
      }

      emitProgress(`${sp.harness} ready (${sp.blockId}); sending prompt`);
      try {
        const askRes = await askPeer(rex, registry, {
          // Without --cwd the caller's repository is the scope, as for a single launch.
          ...firstQuestionScope({ ...sp, askedCwd: isEffectivelyRemote || opts.cwd?.trim() ? sp.askedCwd : undefined }),
          prompt: opts.prompt,
          readOnly: permissionProfile === "read-only",
          subagents,
          allowCrossRepo: opts.allowCrossRepo,
          waitReplyMs: timeoutMs,
          redact: opts.redact,
          env,
        });
        const durationMs = Date.now() - t0;
        emitProgress(
          `${sp.harness} ${askRes.status} (${(durationMs / 1000).toFixed(1)}s)` +
            (askRes.status !== "completed" && askRes.error ? `: ${askRes.error.split(/\r?\n/, 1)[0]}` : ""),
        );
        return {
          harness: sp.harness,
          mode: "pane",
          ok: askRes.status === "completed",
          status: askRes.status,
          blockId: sp.blockId,
          durationMs,
          permissionProfile,
          readOnlyEnforced: sp.readOnlyEnforced,
          dangerousModeApplied: sp.dangerousModeApplied,
          dangerousFlagsUsed: sp.dangerousFlagsUsed,
          replyMarkdown: askRes.replyMarkdown ?? "",
          framedReply: askRes.framedReply ?? "",
          error: askRes.error,
        };
      } catch (err: unknown) {
        const errMsg = formatWorkerError(err, opts.redact !== false);
        const durationMs = Date.now() - t0;
        emitProgress(`${sp.harness} failed (${(durationMs / 1000).toFixed(1)}s): ${errMsg.split(/\r?\n/, 1)[0]}`);
        return {
          harness: sp.harness,
          mode: "pane",
          ok: false,
          status: "failed",
          blockId: sp.blockId,
          durationMs,
          permissionProfile,
          readOnlyEnforced: sp.readOnlyEnforced,
          dangerousModeApplied: sp.dangerousModeApplied,
          dangerousFlagsUsed: sp.dangerousFlagsUsed,
          replyMarkdown: "",
          framedReply: "",
          error: errMsg,
        };
      }
    }),
  );

  const closedPanes: string[] = [];
  const keptPanes: string[] = [];
  let cleanupWarning: string | undefined;

  if (opts.keepPanes) {
    for (const r of results) {
      if (r.blockId) keptPanes.push(r.blockId);
    }
  } else {
    const cleanCompletedBlocks = results
      .filter((r) => r.ok && Boolean(r.blockId))
      .map((r) => r.blockId!);
    const failedBlocks = results
      .filter((r) => !r.ok && Boolean(r.blockId))
      .map((r) => r.blockId!);
    keptPanes.push(...failedBlocks);

    if (cleanCompletedBlocks.length > 0) {
      try {
        const closed = await closeLeasedPanes(rex, {
          blockIds: cleanCompletedBlocks,
          skipIfBusy: true,
          registry,
          env,
        });
        closedPanes.push(...closed.closedBlocks, ...closed.alreadyClosedBlocks);
        const alreadyClosedSet = new Set(closed.alreadyClosedBlocks);
        for (const sk of closed.skipped) {
          if (!alreadyClosedSet.has(sk.blockId)) {
            keptPanes.push(sk.blockId);
          }
        }
      } catch (err: unknown) {
        keptPanes.push(...cleanCompletedBlocks);
        cleanupWarning = `Cleanup failed (panes retained): ${formatWorkerError(err, opts.redact !== false)}`;
      }
    }
  }

  // A pane that is left open after a question that did not finish is closed by its owner. Say with what.
  const left = new Set(keptPanes);
  for (const r of results) {
    if (r.ok || !r.blockId || !left.has(r.blockId)) continue;
    r.closeCommand = closeCommandFor(r.blockId, rex.server);
    if (r.error && !r.error.includes("rex-agents close ")) r.error = `${r.error.replace(/\s+$/, "")} Its pane is still open. To close it, run ${r.closeCommand}.`;
  }

  const hadStartupDialogFailure = results.some(
    (r) =>
      r.status === "spawn_failed" &&
      /requires human confirmation|stopped on a startup prompt/i.test(r.error ?? ""),
  );
  const hadMidTurnBlock = results.some((r) => r.status === "blocked");
  const advisory =
    hadStartupDialogFailure && permissionProfile === "read-only" && !isEffectivelyRemote
      ? "One or more panes stopped on an interactive startup dialog. For unattended one-shot read-only consultations without TUI trust/update modals, pass --headless."
      : hadMidTurnBlock && permissionProfile === "default"
        ? "One or more panes paused mid-turn on a permission prompt. Inspect `rex-agents adapters --json`, ask the user once for confirmation naming exact flags, and re-run with --dangerous for unattended parallel work."
        : launchAdvisory;

  return {
    fanoutId,
    effort: opts.effort,
    writeDir,
    mode: "pane",
    permissionProfile,
    windowId: sharedWindowId,
    keptPanes,
    closedPanes,
    ...(cleanupWarning ? { cleanupWarning } : {}),
    advisory,
    results,
  };
}
