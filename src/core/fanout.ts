import { randomBytes } from "node:crypto";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { PermissionProfile, SubagentPolicy } from "../adapters/types.js";
import { isRexClientSameAsLocal, type RexClient } from "../rex/client.js";
import { safeRealpath } from "../security/policy.js";
import { askPeer } from "./ask.js";
import {
  assertWithinLaunchScope,
  closeLeasedPanes,
  formatSanitizedError,
  runHeadlessPeer,
  spawnPeerInRex,
} from "./spawn.js";

function formatWorkerError(err: unknown, doRedact: boolean): string {
  return formatSanitizedError(err, doRedact);
}

export interface FanoutOptions {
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
  env?: NodeJS.ProcessEnv;
}

export interface FanoutPeerOutcome {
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
}

export interface FanoutResult {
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
  const permissionProfile: PermissionProfile = opts.permissionProfile ?? "read-only";
  const subagents: SubagentPolicy = opts.subagents ?? "allow";
  const timeoutMs = opts.timeoutMs ?? 240_000;

  if (opts.harnesses.length === 0) {
    throw new Error("fanout requires at least one harness (e.g. --harnesses claude,codex,agy)");
  }
  for (const h of opts.harnesses) {
    const ad = registry.get(h);
    if (!ad) {
      throw new Error(`Unknown harness "${h}" in fanout`);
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
    const runs = await Promise.all(
      opts.harnesses.map(async (h): Promise<FanoutPeerOutcome> => {
        const t0 = Date.now();
        try {
          const res = await runHeadlessPeer(registry, {
            harness: h,
            cwd: targetCwd,
            prompt: opts.prompt,
            permissionProfile,
            subagentPolicy: subagents,
            allowCrossRepo: opts.allowCrossRepo,
            timeoutMs,
            redact: opts.redact,
            env,
          });
          return {
            harness: res.harness,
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
            error: formatWorkerError(err, opts.redact !== false),
          };
        }
      }),
    );

    return {
      fanoutId,
      mode: "headless",
      permissionProfile,
      keptPanes: [],
      closedPanes: [],
      results: runs,
    };
  }

  // `mode === "pane"`: Open first peer in a dedicated unfocused window, then tile siblings inside it!
  const spawned: Array<{
    harness: string;
    blockId?: string;
    windowId?: string;
    cwd?: string;
    readOnlyEnforced: boolean;
    dangerousModeApplied: boolean;
    dangerousFlagsUsed: readonly string[];
    bootError?: string;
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

      const sp = await spawnPeerInRex(rex, registry, {
        harness: h,
        cwd: targetCwd,
        placement,
        permissionProfile,
        subagentPolicy: subagents,
        ephemeral: !opts.keepPanes,
        focus: false,
        allowCrossRepo: opts.allowCrossRepo,
        env,
      });

      if (!firstBlockId) {
        sharedWindowId = sp.windowId;
        firstBlockId = sp.blockId;
      } else if (!secondBlockId) {
        secondBlockId = sp.blockId;
      }

      spawned.push({
        harness: sp.harness,
        blockId: sp.blockId,
        windowId: sp.windowId ?? sharedWindowId,
        cwd: sp.cwd,
        readOnlyEnforced: sp.readOnlyEnforced,
        dangerousModeApplied: sp.dangerousModeApplied,
        dangerousFlagsUsed: sp.dangerousFlagsUsed,
      });
    } catch (err: unknown) {
      spawned.push({
        harness: h,
        readOnlyEnforced: false,
        dangerousModeApplied: false,
        dangerousFlagsUsed: [],
        bootError: formatWorkerError(err, opts.redact !== false),
      });
    }
  }

  // Ask all successfully booted panes in parallel!
  const results = await Promise.all(
    spawned.map(async (entry): Promise<FanoutPeerOutcome> => {
      const t0 = Date.now();
      if (!entry.blockId || entry.bootError) {
        return {
          harness: entry.harness,
          mode: "pane",
          ok: false,
          status: "spawn_failed",
          durationMs: Date.now() - t0,
          permissionProfile,
          readOnlyEnforced: entry.readOnlyEnforced,
          dangerousModeApplied: entry.dangerousModeApplied,
          dangerousFlagsUsed: entry.dangerousFlagsUsed,
          replyMarkdown: "",
          framedReply: "",
          error: entry.bootError || "Failed to spawn pane",
        };
      }

      try {
        const askRes = await askPeer(rex, registry, {
          target: entry.blockId,
          prompt: opts.prompt,
          cwdFilter: isEffectivelyRemote
            ? targetCwd !== "."
              ? targetCwd
              : entry.cwd || targetCwd
            : opts.cwd?.trim()
              ? targetCwd
              : undefined,
          readOnly: permissionProfile === "read-only",
          subagents,
          allowCrossRepo: opts.allowCrossRepo,
          waitReplyMs: timeoutMs,
          redact: opts.redact,
          env,
        });
        return {
          harness: entry.harness,
          mode: "pane",
          ok: askRes.status === "completed",
          status: askRes.status,
          blockId: entry.blockId,
          durationMs: Date.now() - t0,
          permissionProfile,
          readOnlyEnforced: entry.readOnlyEnforced,
          dangerousModeApplied: entry.dangerousModeApplied,
          dangerousFlagsUsed: entry.dangerousFlagsUsed,
          replyMarkdown: askRes.replyMarkdown ?? "",
          framedReply: askRes.framedReply ?? "",
          error: askRes.error,
        };
      } catch (err: unknown) {
        return {
          harness: entry.harness,
          mode: "pane",
          ok: false,
          status: "failed",
          blockId: entry.blockId,
          durationMs: Date.now() - t0,
          permissionProfile,
          readOnlyEnforced: entry.readOnlyEnforced,
          dangerousModeApplied: entry.dangerousModeApplied,
          dangerousFlagsUsed: entry.dangerousFlagsUsed,
          replyMarkdown: "",
          framedReply: "",
          error: formatWorkerError(err, opts.redact !== false),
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

  const advisory =
    permissionProfile === "default" && opts.harnesses.length >= 2
      ? "Interactive write-capable fanout without --dangerous may pause on per-tool permission prompts. With explicit user consent, pass --dangerous (run `rex-agents adapters` to inspect per-harness flags)."
      : undefined;

  return {
    fanoutId,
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
