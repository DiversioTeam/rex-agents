import { findFolderOnHost, findHarnessOnHost } from "./hosts.js";
import { requirePrompt } from "./prompt.js";
import { accountFolderEnv, accountLaunchEnv, paneLaunch, usualFolder } from "./accounts.js";
import { carryCodexHooks } from "./sharing.js";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { inspect } from "node:util";
import { AdapterRegistry } from "../adapters/registry.js";
import { checkEffort, getRemoteBinaryEnvVar, hasNestedMultiplexer, isShellProcessName } from "../adapters/helpers.js";
import type { HarnessAdapter, InteractiveLaunchPlan, PermissionProfile, SubagentPolicy } from "../adapters/types.js";
import { CliRexClient, describeExit, isConfirmedBlockMissingError, isRexClientSameAsLocal, type RexClient } from "../rex/client.js";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  readAccountBinding,
  removeAccountBinding,
  writeAccountBinding,
  createPreSpawnLease,
  getProcessStartSignature,
  isProcessInstanceAlive,
  listActiveLeases,
  listPaneAliases,
  normalizeAliasName,
  readPaneRegistration,
  registerPaneSession,
  removeAliasesForBlock,
  setPaneAlias,
  updateLease,
  type PaneLease,
} from "../rex/state.js";
import { isWithinRepoScope, resolveRepoScope, safeRealpath } from "../security/policy.js";
import { frameUntrustedPeerOutput, redactSecrets, sanitizeSingleLine, stripTerminalControls } from "../security/redact.js";
import { askPeer, assertMayAsk, type AskOutcome } from "./ask.js";

export interface SpawnOptions {
  harness: string;
  cwd?: string;
  /** The folder on another machine was looked up already, by a caller that opens several panes there. */
  cwdLookedUp?: boolean;
  alias?: string;
  placement?:
    | { kind: "window"; name?: string; sessionId?: string }
    | { kind: "split"; anchorBlockId: string; direction: "right" | "left" | "above" | "below"; ratio?: number };
  model?: string;
  effort?: string;
  writeDir?: string;
  /** Start on this named account. Local peers only. The sign-in is checked first. */
  account?: string;
  /** Start in the account's folder as it is, whoever is signed in there. */
  asIs?: boolean;
  /** Start as a copy of this conversation, under a new conversation id. Only what `account move` asks for. */
  forkOf?: string;
  permissionProfile?: PermissionProfile;
  subagentPolicy?: SubagentPolicy;
  /** Tools the new peer may not use, in its harness's own words. Only what `account move` passes on. */
  disallowedTools?: readonly string[];
  ephemeral?: boolean;
  focus?: boolean;
  bootTimeoutMs?: number;
  /**
   * Asked when the new pane stops at a question of its harness, with what is on its screen. `true` says the
   * question was answered and the start goes on. Only `account move` has an answer, to one question.
   */
  answer?: (screen: string) => boolean | Promise<boolean>;
  allowCrossRepo?: boolean;
  initialPrompt?: string;
  /** A question follows, so an editor that can't be read yet is worth waiting for. */
  willAsk?: boolean;
  waitReplyMs?: number;
  noWait?: boolean;
  redact?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnResult {
  effort?: string;
  writeDir?: string;
  lease: PaneLease;
  blockId: string;
  /** The folder this launch asked for. Undefined when it named none. */
  askedCwd?: string;
  windowId?: string;
  server?: string;
  alias?: string;
  harness: string;
  cwd: string;
  permissionProfile: PermissionProfile;
  readOnlyEnforced: boolean;
  subagentPolicyEnforced: boolean;
  dangerousModeApplied: boolean;
  dangerousFlagsUsed: readonly string[];
  initialAskOutcome?: AskOutcome;
}

/**
 * Scrub caller-harness environment variables before launching a headless child process
 * so `claude -p`, `agy -p`, `codex exec`, and `pi -p` never collide with the parent's
 * TUI state, embedded language server, or Rex pane OSC records.
 */
export function buildScrubbedHeadlessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  depthIncrement = 1,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (
      key === "CLAUDECODE" ||
      key.startsWith("CLAUDE_CODE_") ||
      key.startsWith("ANTIGRAVITY_") ||
      key.startsWith("CODEX_SANDBOX") ||
      key === "REX_BLOCK" ||
      key === "OSC7577_TOKEN"
    ) {
      continue;
    }
    clean[key] = val;
  }
  const curDepth = Number(baseEnv.REX_AGENTS_DEPTH ?? 0) || 0;
  clean.REX_AGENTS_DEPTH = String(curDepth + depthIncrement);
  clean.REX_AGENTS_MAX_DEPTH = baseEnv.REX_AGENTS_MAX_DEPTH || "1";
  const prevChain = (baseEnv.REX_AGENTS_CHAIN || "").trim();
  const callerBlock = (baseEnv.REX_BLOCK || "").trim();
  clean.REX_AGENTS_CHAIN = [prevChain, callerBlock].filter(Boolean).join(",");
  clean.PI_PROGRAM_STATUS = "0";
  return clean;
}

export function assertWithinLaunchScope(
  targetCwd: string,
  adapterId: string,
  allowCrossRepo: boolean | undefined,
  actionLabel: "spawn" | "run headless",
): void {
  if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${targetCwd}`);
  }

  const callerRepo = resolveRepoScope(process.cwd());
  const targetRepo = resolveRepoScope(targetCwd);
  if (
    !isWithinRepoScope(callerRepo, targetRepo, {
      allowCrossRepo: allowCrossRepo ?? false,
      allowSiblingWorktrees: true,
    })
  ) {
    throw new Error(
      `Refusing to ${actionLabel} ${adapterId} in outside-repository directory "${targetCwd}" without --allow-cross-repo.`,
    );
  }
}

export function checkedWriteDir(adapter: HarnessAdapter, opts: {
  writeDir?: string; permissionProfile?: PermissionProfile; allowCrossRepo?: boolean; subagentPolicy?: SubagentPolicy;
}, remote = false): string | undefined {
  if (opts.writeDir === undefined) return;
  if (!adapter.capabilities.writeDirectory || remote) throw new Error("--write-dir requires a local Pi launch.");
  if (opts.permissionProfile !== "default" || opts.subagentPolicy === "encourage") {
    throw new Error("--write-dir conflicts with other permission profiles or encouraged subagents.");
  }
  if (!opts.writeDir || !lstatSync(resolve(opts.writeDir), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("--write-dir requires an existing directory, not a symlink.");
  }
  const root = realpathSync(opts.writeDir);
  if (realpathSync(resolve(opts.writeDir)) !== root) throw new Error("--write-dir cannot traverse a symlink before ..");
  if (dirname(root) === root) throw new Error("--write-dir cannot be the filesystem root.");
  assertWithinLaunchScope(root, adapter.id, opts.allowCrossRepo, "spawn");
  return root;
}

async function getRemoteStart(
  adapter: HarnessAdapter,
  rex: RexClient,
  hostId: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const server = rex.server!;
  const envKey = getRemoteBinaryEnvVar(adapter.id);
  const override = env[envKey]?.trim();
  const preferredName = adapter.primaryBinaryName?.trim() || adapter.id;
  const hasDisallowedControlChar = (p: string): boolean => /[\0\r\n\t\v\f]/.test(p);
  if (override) {
    if (!override.startsWith("/") || hasDisallowedControlChar(override)) {
      throw new Error(
        `Invalid ${envKey}="${override}": remote launches require an absolute POSIX executable path without control characters (for example /usr/local/bin/${basename(preferredName)}).`,
      );
    }
    return [override];
  }
  if (preferredName.startsWith("/") && !hasDisallowedControlChar(preferredName)) {
    return [preferredName];
  }
  const found = rex instanceof CliRexClient ? await findHarnessOnHost(server, hostId, adapter.id, rex.binaryPath, env) : { problem: "nothing here can look there" };
  if (found.start) return found.start;
  const where = `set ${envKey}=/abs/path/to/${basename(preferredName)}`;
  // Not installed and not seen are two things to do: install it, or try again.
  throw new Error(found.notInstalled
    ? `${adapter.displayName} isn't installed on "${server}", where programs are looked for. Nothing was started. ` +
      `See \`rex-agents hosts ${server}\`. If it is somewhere else there, ${where}.`
    : `${adapter.displayName} could not be looked for on "${server}": ${sanitizeSingleLine(found.problem ?? "it took too long to look around", 160)}. Nothing was started. ` +
      `Try again, or see \`rex-agents hosts ${server}\`. If you know where it is there, ${where}.`);
}

/**
 * Where a folder on another machine really is. A link would look like another folder than the one the harness
 * reports, and a missing one makes Rex start it elsewhere: that is refused. When nothing there could look, the
 * folder stays as it was asked for.
 */
export async function folderOnHost(rex: RexClient, folder: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (folder === "." || !(rex instanceof CliRexClient)) return folder;
  const found = await findFolderOnHost(rex.server!, folder, rex.binaryPath, env);
  if (found === null) throw new Error(`There is no folder "${folder}" on "${rex.server}" that can be opened. Nothing was started.`);
  return found ?? folder;
}

const shellWord = (arg: string) => /^[a-zA-Z0-9:_.@-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";

/** The command that closes a pane this caller opened, also one that waits for a person. */
export function closeCommandFor(blockId: string, server?: string): string {
  return "rex-agents close " + shellWord(blockId) + " --include-needs-human" + (server ? " --host " + shellWord(server) : "");
}

/**
 * The command that asks a pane that was just opened its next question. On this machine its name is enough, or
 * its ID when it has none; from another repository that takes --allow-cross-repo. On another machine the pane
 * is named by its ID and the lease it was opened with, because folders there can't be compared with this one.
 */
export function askNextCommand(opened: { blockId: string; alias?: string; server?: string; lease: { leaseId: string; cwd: string } },
  onAnotherMachine: boolean, here = process.cwd()): string {
  const question = ' "your question"';
  if (onAnotherMachine) {
    return "rex-agents ask " + shellWord(opened.blockId) + " --host " + shellWord(opened.server ?? "") + " --lease-id " + shellWord(opened.lease.leaseId) + question;
  }
  const outside = !isWithinRepoScope(resolveRepoScope(here), resolveRepoScope(opened.lease.cwd), { allowCrossRepo: false, allowSiblingWorktrees: false });
  return "rex-agents ask " + shellWord(opened.alias ? `@${opened.alias}` : opened.blockId) + (outside ? " --allow-cross-repo" : "") + question;
}

export interface OpenedPeerPane {
  lease: PaneLease;
  blockId: string;
  windowId?: string;
  adapter: HarnessAdapter;
  plan: InteractiveLaunchPlan;
  targetCwd: string;
  isEffectivelyRemote: boolean;
  permissionProfile: PermissionProfile;
  subagentPolicy: SubagentPolicy;
  normalizedAlias?: string;
  hostId: string;
  serverInstanceId: string;
}

/** The first question goes to the pane that was opened for it, and only if it is in the folder that was asked for. */
export function firstQuestionScope(opened: { blockId: string; lease: PaneLease; askedCwd?: string }) {
  return { target: opened.blockId, ownLaunchLeaseId: opened.lease.leaseId, cwdFilter: opened.askedCwd };
}

export async function openPeerPaneInRex(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: SpawnOptions,
): Promise<OpenedPeerPane> {
  let env = opts.env ?? process.env;
  if (opts.initialPrompt !== undefined) {
    requirePrompt(opts.initialPrompt);
    assertMayAsk(env);
  }
  const isRemoteServer = Boolean(rex.server);
  const normalizedAlias = opts.alias ? normalizeAliasName(opts.alias) : undefined;
  const adapter = registry.get(opts.harness);
  if (!adapter) {
    throw new Error(
      `Unknown harness "${opts.harness}". Available adapters: ${registry
        .list()
        .map((a) => a.id)
        .join(", ")}`,
    );
  }
  // A named account is a folder on this machine. The sign-in is checked before anything opens.
  if (opts.account && isRemoteServer) {
    throw new Error("--account starts local peers only. Accounts are folders on this machine.");
  }

  if (!adapter.capabilities.interactiveTui) {
    throw new Error(`${adapter.id} only supports --headless execution`);
  }
  const permissionProfile = opts.permissionProfile ?? "default";
  const writeDir = checkedWriteDir(adapter, { ...opts, permissionProfile }, Boolean(rex.server));
  checkEffort(adapter, opts.effort);
  const who = rex.whoami();
  const isSameLocalInstance = isRexClientSameAsLocal(rex, who);
  const isEffectivelyRemote = isRemoteServer && !isSameLocalInstance;
  // One decision about accounts for this pane, asked once it is known where the pane really opens: this machine
  // reached by its own host label is this machine. Another machine has folders of its own and is asked nothing.
  const pane = isEffectivelyRemote ? { env, prefix: [] as string[], launch: undefined } : paneLaunch(adapter.id, { account: opts.account, asIs: opts.asIs, cwd: opts.cwd || process.cwd() }, env);
  const accountLaunch = pane.launch;
  env = pane.env;
  if (accountLaunch && adapter.id === "codex") {
    // Codex would ask in the new pane whether its hooks may run, though the person answered that already.
    try {
      carryCodexHooks(accountLaunch.folder, usualFolder("codex", env));
    } catch {
      // Then Codex asks, and the pane says so.
    }
  }

  let targetCwd: string;
  if (isEffectivelyRemote) {
    const rawRemoteCwd = opts.cwd?.trim();
    if (rawRemoteCwd && rawRemoteCwd !== "." && !rawRemoteCwd.startsWith("/")) {
      throw new Error(
        `Invalid remote --cwd "${opts.cwd}": explicit remote working directories must be absolute POSIX paths (e.g. /srv/project) so harnesses do not resolve relative paths twice.`,
      );
    }
    targetCwd = rawRemoteCwd || ".";
    if (!opts.cwdLookedUp) targetCwd = await folderOnHost(rex, targetCwd, env);
  } else {
    targetCwd = safeRealpath(opts.cwd || process.cwd());
    assertWithinLaunchScope(targetCwd, adapter.id, opts.allowCrossRepo, "spawn");
  }

  if (permissionProfile === "dangerous" && !adapter.capabilities.dangerousMode?.supported) {
    throw new Error(
      `Harness "${adapter.id}" (${adapter.displayName}) does not declare support for --dangerous mode.`,
    );
  }

  // Preserve the originating local pane ID even when spawning onto a remote Rex server so
  // `close --host <label> --mine` stays scoped strictly to leases created by this caller.
  const callerBlockId = isEffectivelyRemote
    ? env.REX_BLOCK?.trim() || null
    : env.REX_BLOCK?.trim() || who.block_id || null;
  const sessionId =
    (opts.placement?.kind === "window" ? opts.placement.sessionId : undefined) ||
    (!isEffectivelyRemote ? who.session_id : undefined) ||
    rex.listSessions()[0]?.session_id;
  if (!sessionId) {
    throw new Error(
      isEffectivelyRemote
        ? `No active Rex session found on remote host "${rex.server}" to spawn peer pane into.`
        : "No active Rex session found to spawn peer pane into.",
    );
  }

  const subagentPolicy: SubagentPolicy = opts.subagentPolicy ?? "allow";
  const remoteStart = isEffectivelyRemote
    ? await getRemoteStart(adapter, rex, who.host_id, env)
    : undefined;
  const launchAdapter: HarnessAdapter = isEffectivelyRemote
    ? Object.assign(Object.create(adapter) as HarnessAdapter, {
        resolveBinary: () => ({
          executable: remoteStart![0]!,
          prefixArgs: remoteStart!.slice(1),
          source: "env_override" as const,
        }),
      })
    : adapter;
  const plan = launchAdapter.buildInteractiveLaunch({
    cwd: targetCwd,
    model: opts.model,
    effort: opts.effort,
    writeDir,
    permissionProfile,
    subagentPolicy,
    ...(opts.forkOf ? { forkOf: opts.forkOf } : {}),
    ...(opts.disallowedTools?.length ? { disallowedTools: opts.disallowedTools } : {}),
    env,
  });
  // The pane inherits nothing from the caller, so the account's folder goes into the command itself.
  const launchCommand = isEffectivelyRemote
    ? [remoteStart![0]!, ...plan.command.slice(1)]
    : [...pane.prefix, ...plan.command];

  const placement = opts.placement ?? {
    kind: "window",
    name: normalizedAlias ? `@${normalizedAlias}` : `Peer: ${adapter.displayName}`,
    sessionId,
  };
  const ownsWindow = placement.kind === "window";

  // 1. Journal lease BEFORE calling Rex so crashes never orphan untracked blocks.
  let lease = await createPreSpawnLease(
    {
      hostId: who.host_id,
      serverInstanceId: who.instance_id,
      sessionId,
      harness: adapter.id,
      cwd: targetCwd,
      sessionUuid: plan.sessionUuid,
      ownerBlockId: callerBlockId,
      writeDir,
      account: accountLaunch?.account,
      ephemeral: opts.ephemeral ?? false,
      ownsWindow,
      permissionProfile,
      readOnlyEnforced: plan.readOnlyEnforced,
    },
    env,
  );

  // 2. Open pane via direct `--shell=none` execution on both local and remote Rex servers
  // so shell aliases (e.g. `alias pi='pnpm install'`) can never hijack harness launches.
  const created =
    placement.kind === "split"
      ? rex.openSplit({
          anchorBlockId: placement.anchorBlockId,
          direction: placement.direction,
          ratio: placement.ratio,
          cwd: targetCwd,
          label: lease.labelTag,
          focus: opts.focus ?? false,
          keepOpen: true,
          command: launchCommand,
        })
      : rex.openWindow({
          sessionId,
          name: placement.name || (normalizedAlias ? `@${normalizedAlias}` : `Peer: ${adapter.displayName}`),
          cwd: targetCwd,
          label: lease.labelTag,
          focus: opts.focus ?? false,
          keepOpen: true,
          command: launchCommand,
        });

  const blockId = created.block_ids?.[0];
  if (!blockId) {
    await updateLease(lease.leaseId, { status: "released" }, env);
    throw new Error(`Rex did not return a block_id when spawning ${adapter.id}`);
  }

  // What this pane's peer was started with, before anything is sent to it. A pane whose record can't be written
  // would be a pane nobody holds to its account: it is closed again, and the launch says why.
  if (accountLaunch) {
    try {
      writeAccountBinding(
        {
          blockId,
          harness: adapter.id,
          account: accountLaunch.account,
          folder: accountLaunch.folder,
          usual: accountLaunch.home === null,
          identity: accountLaunch.identity,
          unchecked: !accountLaunch.checked,
          cwd: targetCwd,
        },
        env,
      );
    } catch (err) {
      let left = "";
      try {
        rex.closeBlock(blockId);
      } catch {
        left = ` The pane ${blockId} could not be closed again: close it yourself.`;
      }
      await updateLease(lease.leaseId, { status: "released", blockId }, env).catch(() => undefined);
      throw new Error(`The account this peer was started on could not be written down (${err instanceof Error ? err.message : String(err)}), so it was not kept.${left}`);
    }
  }

  lease =
    (await updateLease(
      lease.leaseId,
      {
        blockId,
        windowId: created.window_id,
      },
      env,
    )) ?? lease;

  return {
    lease,
    blockId,
    windowId: created.window_id,
    adapter,
    plan,
    targetCwd,
    isEffectivelyRemote,
    permissionProfile,
    subagentPolicy,
    normalizedAlias,
    hostId: who.host_id,
    serverInstanceId: who.instance_id,
  };
}

export async function waitForOpenedPeerPane(
  rex: RexClient,
  registry: AdapterRegistry,
  opened: OpenedPeerPane,
  opts: SpawnOptions,
): Promise<SpawnResult> {
  const env = accountFolderEnv(opened.adapter.id, opts.account, opts.env ?? process.env);
  const {
    blockId,
    windowId,
    adapter,
    plan,
    targetCwd,
    isEffectivelyRemote,
    permissionProfile,
    subagentPolicy,
    normalizedAlias,
    hostId,
    serverInstanceId,
  } = opened;
  let lease = opened.lease;

  // 3. Wait for positive TUI readiness (NEVER auto-press Enter on trust/login dialogs!).
  let bootDeadline = Date.now() + (opts.bootTimeoutMs ?? 45_000);
  let answers = 0;
  // A question that whoever opened the pane can answer is not a stop. Twice at most: nothing asks more often.
  const answered = async (screen: string): Promise<boolean> => {
    if (!opts.answer || answers >= 2 || !(await opts.answer(screen))) return false;
    answers++;
    bootDeadline = Math.max(bootDeadline, Date.now() + Math.min(opts.bootTimeoutMs ?? 45_000, 20_000));
    return true;
  };
  const stopped = (message: string, screen: string): Error => Object.assign(new Error(message), { screen });
  let idleSince: number | undefined;
  let spawnedPid: number | undefined;
  let reachedReady = false;
  let observedCwd = targetCwd;
  // Require startup blocked/dialog indicators to persist across consecutive polls so transient
  // OAuth/session-load flashes (e.g. Antigravity CLI briefly reporting `auth: Sign in required`
  // for ~300-500ms while loading saved credentials) never abort healthy boots.
  let oscBlockedStreak = 0;
  let screenDialogStreak = 0;
  let droppedToShellStreak = 0;
  const OSC_BLOCKED_CONFIRM_TICKS = 3;
  const SCREEN_DIALOG_CONFIRM_TICKS = 2;
  const DROPPED_TO_SHELL_CONFIRM_TICKS = 4;

  const cleanup = " To close this lease, run " + closeCommandFor(blockId, rex.server) + ".";
  const dialogHint = cleanup + (adapter.buildHeadlessExec && !isEffectivelyRemote
    ? " For a separate unattended read-only question, try rex-agents ask new:" + adapter.id +
      " --headless --read-only 'Summarize the project structure'."
    : "");
  while (Date.now() < bootDeadline) {
    await new Promise((r) => setTimeout(r, 450));
    const proc = rex.getBlockProcess(blockId);
    if (proc.last_exit !== null && proc.last_exit !== undefined) {
      const screen = stripTerminalControls(rex.captureBlock(blockId, { trim: true, maxChars: 4000 }));
      await updateLease(lease.leaseId, { status: "needs_human" }, env);
      throw new Error(
        `Spawned ${adapter.displayName} pane (${blockId}) ${describeExit(proc.last_exit)} right after it started:\n${screen}`,
      );
    }

    const statusRecords = rex.getBlockProgramStatus(blockId);
    const resumeRecords = rex.getBlockResumeRecords(blockId);
    const registration = isEffectivelyRemote ? null : readPaneRegistration(blockId, undefined, env);
    const detected = !hasNestedMultiplexer(proc) && adapter.detectProcess({
      blockId,
      title: "",
      process: proc,
      statusRecords,
      resumeRecords,
      registration,
      env,
      isRemoteHost: isEffectivelyRemote,
    });

    if (detected) {
      droppedToShellStreak = 0;
      spawnedPid = detected.harnessPid;
      const st = evaluateProgramStatusTree(statusRecords, detected.harnessPid);
      if (st.isBlocked) {
        oscBlockedStreak++;
        if (oscBlockedStreak >= OSC_BLOCKED_CONFIRM_TICKS) {
          const asked = stripTerminalControls(rex.captureBlock(blockId, { trim: true, maxChars: 6000 }));
          if (await answered(asked)) {
            oscBlockedStreak = 0;
            continue;
          }
          await updateLease(
            lease.leaseId,
            {
              status: "needs_human",
              spawnedPid,
              spawnedStartSig: isEffectivelyRemote ? null : getProcessStartSignature(spawnedPid),
            },
            env,
          );
          throw stopped(
            `Spawned ${adapter.displayName} pane (${blockId}) stopped on a startup prompt (${st.blockedKind}: ${st.blockedMessage}). Leaving pane open for user inspection.${dialogHint}`,
            asked,
          );
        }
        continue;
      }
      oscBlockedStreak = 0;

      const screen = rex.captureBlock(blockId, { trim: true, maxChars: 4000 });
      const classified = adapter.classifyScreen(screen);
      if (classified.state === "dialog_blocked") {
        screenDialogStreak++;
        if (screenDialogStreak >= SCREEN_DIALOG_CONFIRM_TICKS) {
          if (await answered(stripTerminalControls(screen))) {
            screenDialogStreak = 0;
            continue;
          }
          await updateLease(
            lease.leaseId,
            {
              status: "needs_human",
              spawnedPid,
              spawnedStartSig: isEffectivelyRemote ? null : getProcessStartSignature(spawnedPid),
            },
            env,
          );
          throw stopped(
            `Spawned ${adapter.displayName} pane (${blockId}) requires human confirmation (${classified.reason ?? "dialog"}). Leaving pane open.${dialogHint}`,
            stripTerminalControls(screen),
          );
        }
        continue;
      }
      screenDialogStreak = 0;

      const readyByOsc = adapter.capabilities.osc7501Support !== "none" && st.isResting;
      const readyByScreen =
        (adapter.capabilities.osc7501Support === "none" ||
          (adapter.capabilities.screenWhenNoStatus === true && !statusRecords.length)) && classified.state === "ready";
      // A harness can report idle a moment before it draws its editor. One that goes back to work in between
      // has not begun to draw: the wait starts again at its next idle report.
      if (readyByOsc) idleSince ??= Date.now();
      else idleSince = undefined;
      const patience = classified.state === "unknown" ? (opts.willAsk || opts.initialPrompt ? 20_000 : 3_000) : adapter.editorDrawn?.(screen) === false ? 3_000 : 0;
      const notDrawnYet = idleSince !== undefined && Date.now() < Math.min(idleSince + patience, bootDeadline - 1_000);
      if ((readyByOsc || readyByScreen) && !notDrawnYet) {
        const harnessEntry =
          proc.foreground?.pid === detected.harnessPid
            ? proc.foreground
            : proc.ancestors?.find((a) => a.pid === detected.harnessPid);
        // Only what the running process says. Another machine's answer must at least be a path.
        const procCwd = (harnessEntry?.cwd || (detected.isForegroundItself ? proc.foreground?.cwd : undefined) || "").trim();
        if (procCwd && (!isEffectivelyRemote || (procCwd.startsWith("/") && !/[\0-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(procCwd)))) observedCwd = procCwd;
        reachedReady = true;
        break;
      }
    } else if (proc.foreground && isShellProcessName(proc.foreground.name)) {
      oscBlockedStreak = 0;
      screenDialogStreak = 0;
      // Wrapper shims (e.g. pnpm/npm `#!/bin/sh` launchers for `pi`) run briefly as non-login
      // shells (`script` set or `argv0` like `"/bin/sh"` rather than login `"-zsh"`/`"-bash"`)
      // before `exec`ing or emitting OSC records. Only fail once a bare interactive shell persists.
      const isWrapperScript =
        Boolean(proc.foreground.script?.trim()) ||
        (Boolean(proc.foreground.argv0?.trim()) && !proc.foreground.argv0!.trim().startsWith("-"));
      if (isWrapperScript) {
        droppedToShellStreak = 0;
      } else {
        droppedToShellStreak++;
        if (droppedToShellStreak >= DROPPED_TO_SHELL_CONFIRM_TICKS) {
          const screen = stripTerminalControls(rex.captureBlock(blockId, { trim: true, maxChars: 4000 }));
          await updateLease(
            lease.leaseId,
            {
              status: "needs_human",
              spawnedPid: proc.foreground.pid,
              spawnedStartSig: isEffectivelyRemote ? null : getProcessStartSignature(proc.foreground.pid),
            },
            env,
          );
          throw new Error(
            `Spawned ${adapter.displayName} pane (${blockId}) dropped back to shell before starting:\n${screen}`,
          );
        }
      }
    } else {
      oscBlockedStreak = 0;
      screenDialogStreak = 0;
      droppedToShellStreak = 0;
    }
  }

  if (!reachedReady || !spawnedPid) {
    await updateLease(
      lease.leaseId,
      {
        status: "needs_human",
        ...(spawnedPid
          ? {
              spawnedPid,
              spawnedStartSig: isEffectivelyRemote ? null : getProcessStartSignature(spawnedPid),
            }
          : {}),
      },
      env,
    );
    throw new Error(
      `Timed out waiting for ${adapter.displayName} (${blockId}) to reach ready state. Leaving pane open for inspection.`,
    );
  }

  lease =
    (await updateLease(
      lease.leaseId,
      {
        status: "active",
        // A later --lease-id trusts this folder, so it is the one that was asked for, whatever the process says.
        cwd: targetCwd === "." ? observedCwd : targetCwd,
        spawnedPid,
        spawnedStartSig: isEffectivelyRemote ? null : getProcessStartSignature(spawnedPid),
      },
      env,
    )) ?? lease;
  // The record of what this peer was started with now names its program too.
  const bound = isEffectivelyRemote ? null : readAccountBinding(blockId, env);
  if (bound?.state === "found") writeAccountBinding({ ...bound.binding, pid: spawnedPid }, env);

  if (!isEffectivelyRemote && plan.sessionUuid) {
    registerPaneSession(
      {
        hostId,
        blockId,
        pid: spawnedPid,
        harness: adapter.id,
        sessionId: plan.sessionUuid,
        cwd: targetCwd,
      },
      env,
    );
  }

  if (normalizedAlias) {
    await setPaneAlias(
      {
        alias: normalizedAlias,
        blockId,
        serverInstanceId,
        hostId,
        server: rex.server,
        harness: adapter.id,
      },
      env,
    );
  }

  // The folder that was asked for, as it really is, or where the harness says it started.
  const askedCwd = isEffectivelyRemote
    ? targetCwd !== "." ? targetCwd : observedCwd
    : opts.cwd?.trim() ? targetCwd : undefined;
  let initialAskOutcome: AskOutcome | undefined;
  if (opts.initialPrompt) {
    const stillOpen = ` The new pane is still open.${cleanup}`;
    initialAskOutcome = await askPeer(rex, registry, {
      ...firstQuestionScope({ blockId, lease, askedCwd }),
      prompt: opts.initialPrompt,
      readOnly: permissionProfile === "read-only",
      subagents: subagentPolicy,
      allowCrossRepo: opts.allowCrossRepo,
      waitReplyMs: opts.waitReplyMs,
      noWait: opts.noWait,
      redact: opts.redact,
      env,
    }).catch((err: unknown) => {
      throw new Error((err instanceof Error ? err.message : String(err)) + stillOpen);
    });
    if (initialAskOutcome.error && ["failed", "blocked", "timed_out"].includes(initialAskOutcome.status)) {
      initialAskOutcome.error += stillOpen;
    }
  }

  return {
    lease,
    blockId,
    askedCwd,
    windowId,
    server: rex.server,
    alias: normalizedAlias,
    harness: adapter.id,
    cwd: observedCwd,
    permissionProfile,
    readOnlyEnforced: plan.readOnlyEnforced,
    subagentPolicyEnforced: plan.subagentPolicyEnforced,
    dangerousModeApplied: plan.dangerousModeApplied ?? false,
    dangerousFlagsUsed: plan.dangerousFlagsUsed ?? [],
    effort: opts.effort,
    writeDir: lease.writeDir,
    initialAskOutcome,
  };
}

export async function spawnPeerInRex(
  rex: RexClient,
  registry: AdapterRegistry,
  opts: SpawnOptions,
): Promise<SpawnResult> {
  const opened = await openPeerPaneInRex(rex, registry, opts);
  return waitForOpenedPeerPane(rex, registry, opened, opts);
}

export interface HeadlessRunResult {
  effort?: string;
  writeDir?: string;
  harness: string;
  ok: boolean;
  durationMs: number;
  permissionProfile: PermissionProfile;
  readOnlyEnforced: boolean;
  subagentPolicyEnforced: boolean;
  dangerousModeApplied: boolean;
  dangerousFlagsUsed: readonly string[];
  sessionId?: string;
  replyMarkdown: string;
  framedReply: string;
  error?: string;
}

/**
 * Run a one-shot headless peer consultation in an isolated detached POSIX process group,
 * reaping `-pgid` cleanly on timeout or cancellation.
 */
export function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error) return String(err.message);
    return String(err);
  } catch {
    try {
      return inspect(err, { depth: 1, breakLength: Infinity });
    } catch {
      return "Unknown error";
    }
  }
}

export function formatSanitizedError(err: unknown, doRedact: boolean): string {
  const clean = stripTerminalControls(safeErrorMessage(err));
  return doRedact ? redactSecrets(clean) : clean;
}

function formatHeadlessError(raw: string | undefined, doRedact: boolean): string | undefined {
  if (raw === undefined) return undefined;
  const clean = stripTerminalControls(raw);
  return doRedact ? redactSecrets(clean) : clean;
}

export async function runHeadlessPeer(
  registry: AdapterRegistry,
  opts: {
    harness: string;
    cwd: string;
    prompt: string;
    model?: string;
    effort?: string;
    writeDir?: string;
    permissionProfile?: PermissionProfile;
    subagentPolicy?: SubagentPolicy;
    allowCrossRepo?: boolean;
    timeoutMs?: number;
    redact?: boolean;
    /** Start on this named account. The sign-in is checked first. */
    account?: string;
    /** Start in the account's folder as it is, whoever is signed in there. */
    asIs?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): Promise<HeadlessRunResult> {
  requirePrompt(opts.prompt);
  let env = opts.env ?? process.env;
  const curDepth = Number(env.REX_AGENTS_DEPTH ?? 0) || 0;
  const maxDepth = Number(env.REX_AGENTS_MAX_DEPTH ?? 1) || 1;
  if (curDepth >= maxDepth) {
    throw new Error(`Refusing nested headless peer run at REX_AGENTS_DEPTH=${curDepth} (max=${maxDepth})`);
  }

  const adapter = registry.get(opts.harness);
  if (!adapter || !adapter.buildHeadlessExec) {
    throw new Error(`Harness "${opts.harness}" does not support --headless execution`);
  }
  env = accountLaunchEnv(adapter.id, opts.account, env, opts.asIs, opts.cwd || process.cwd());

  const targetCwd = safeRealpath(opts.cwd || process.cwd());
  assertWithinLaunchScope(targetCwd, adapter.id, opts.allowCrossRepo, "run headless");

  const effectiveProfile: PermissionProfile = opts.permissionProfile ?? (opts.writeDir !== undefined ? "default" : "read-only");
  if (effectiveProfile === "dangerous" && !adapter.capabilities.dangerousMode?.supported) {
    throw new Error(
      `Harness "${adapter.id}" (${adapter.displayName}) does not declare support for --dangerous mode.`,
    );
  }
  const writeDir = checkedWriteDir(adapter, { ...opts, permissionProfile: effectiveProfile });
  checkEffort(adapter, opts.effort);
  const plan = adapter.buildHeadlessExec({
    cwd: targetCwd,
    prompt: opts.prompt,
    model: opts.model,
    effort: opts.effort,
    writeDir,
    permissionProfile: effectiveProfile,
    subagentPolicy: opts.subagentPolicy ?? "allow",
    env,
  });
  const effectivePlanCwd = safeRealpath(plan.cwd || targetCwd);
  assertWithinLaunchScope(effectivePlanCwd, adapter.id, opts.allowCrossRepo, "run headless");
  const dangerousModeApplied = plan.dangerousModeApplied ?? false;
  const dangerousFlagsUsed = plan.dangerousFlagsUsed ?? [];

  const childEnv = buildScrubbedHeadlessEnv(env, 1);
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const t0 = Date.now();

  return new Promise<HeadlessRunResult>((resolvePromise) => {
    const child = spawn(plan.executable, plan.args, {
      cwd: effectivePlanCwd,
      env: childEnv,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const MAX_BYTES = 4 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stdinDeliveryError: string | undefined;
    const doRedact = opts.redact !== false;

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Already exited.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 2000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("error", () => {
      // Ignore stream errors; exit/error handlers settle the promise.
    });
    child.stderr.on("error", () => {
      // Ignore stream errors; exit/error handlers settle the promise.
    });
    child.stdin.on("error", (err) => {
      // Record stdin delivery errors (e.g. EPIPE when a worker exits before consuming stdin)
      // without letting an unhandled stream error crash the coordinator.
      if (plan.stdinPrompt !== undefined && !stdinDeliveryError) {
        stdinDeliveryError = formatSanitizedError(err, doRedact);
      }
    });
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_BYTES) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_BYTES) stderr += chunk;
    });

    if (plan.stdinPrompt !== undefined) {
      try {
        child.stdin.write(plan.stdinPrompt, "utf8");
      } catch (err: unknown) {
        if (!stdinDeliveryError) stdinDeliveryError = formatSanitizedError(err, doRedact);
      }
    }
    try {
      child.stdin.end();
    } catch (err: unknown) {
      if (plan.stdinPrompt !== undefined && !stdinDeliveryError) {
        stdinDeliveryError = formatSanitizedError(err, doRedact);
      }
    }

    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        harness: adapter.id,
        ok: false,
        durationMs: Date.now() - t0,
        effort: opts.effort,
        writeDir,
        permissionProfile: effectiveProfile,
        readOnlyEnforced: plan.readOnlyEnforced,
        subagentPolicyEnforced: plan.subagentPolicyEnforced,
        dangerousModeApplied,
        dangerousFlagsUsed,
        replyMarkdown: "",
        framedReply: "",
        error: formatSanitizedError(err, doRedact),
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - t0;
      if (timedOut) {
        resolvePromise({
          harness: adapter.id,
          ok: false,
          durationMs,
          effort: opts.effort,
          writeDir,
          permissionProfile: effectiveProfile,
          readOnlyEnforced: plan.readOnlyEnforced,
          subagentPolicyEnforced: plan.subagentPolicyEnforced,
          dangerousModeApplied,
          dangerousFlagsUsed,
          replyMarkdown: "",
          framedReply: "",
          error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
        });
        return;
      }

      try {
        const parsed = plan.parseOutput(stdout, stderr, code ?? 1);
        const clean = stripTerminalControls(parsed.replyMarkdown || "");
        const safeBody = doRedact ? redactSecrets(clean) : clean;
        // Child close can precede the pipe error when a worker exits with a
        // pending write. A zero exit alone cannot confirm prompt delivery.
        if (plan.stdinPrompt !== undefined && !child.stdin.writableFinished) {
          stdinDeliveryError ??= "worker closed before stdin finished writing";
        }
        const deliveryFailed = Boolean(stdinDeliveryError);
        const parsedErr = formatHeadlessError(parsed.error, doRedact);
        const finalError = deliveryFailed
          ? parsedErr || `Prompt stdin delivery failed (${stdinDeliveryError})`
          : parsedErr;

        resolvePromise({
          harness: adapter.id,
          ok: parsed.ok && !deliveryFailed,
          durationMs,
          effort: opts.effort,
          writeDir,
          permissionProfile: effectiveProfile,
          readOnlyEnforced: plan.readOnlyEnforced,
          subagentPolicyEnforced: plan.subagentPolicyEnforced,
          dangerousModeApplied,
          dangerousFlagsUsed,
          sessionId: parsed.sessionId,
          replyMarkdown: safeBody,
          framedReply: frameUntrustedPeerOutput({
            harness: adapter.id,
            blockId: "headless",
            cwd: effectivePlanCwd,
            fidelity: "structured_transcript",
            content: safeBody,
            redact: doRedact,
          }),
          error: finalError,
        });
      } catch (err: unknown) {
        resolvePromise({
          harness: adapter.id,
          ok: false,
          durationMs,
          effort: opts.effort,
          writeDir,
          permissionProfile: effectiveProfile,
          readOnlyEnforced: plan.readOnlyEnforced,
          subagentPolicyEnforced: plan.subagentPolicyEnforced,
          dangerousModeApplied,
          dangerousFlagsUsed,
          replyMarkdown: "",
          framedReply: "",
          error: formatSanitizedError(err, doRedact),
        });
      }
    });
  });
}

/**
 * Safely close leased panes with 3-way verification:
 * 1. Active lease exists for `(serverInstanceId, blockId)`.
 * 2. Spawned PID + start signature still match (a human hasn't exited & reused the shell).
 * 3. Never closes a window unless every remaining block in that window holds an active lease.
 */
export async function closeLeasedPanes(
  rex: RexClient,
  opts: {
    blockIds?: readonly string[];
    onlyMine?: boolean;
    includeNeedsHuman?: boolean;
    skipIfBusy?: boolean;
    registry?: AdapterRegistry;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{
  closedBlocks: string[];
  alreadyClosedBlocks: string[];
  skipped: Array<{ blockId: string; reason: string }>;
}> {
  const env = opts.env ?? process.env;
  const isRemoteServer = Boolean(rex.server);
  const who = rex.whoami();
  const isSameLocalInstance = isRexClientSameAsLocal(rex, who);
  const callerBlockId = isRemoteServer
    ? env.REX_BLOCK?.trim() || (isSameLocalInstance ? who.block_id || null : null)
    : env.REX_BLOCK?.trim() || who.block_id || null;
  const localSelfBlockId = isSameLocalInstance ? callerBlockId : null;

  if (opts.onlyMine && !callerBlockId) {
    throw new Error(
      "Refusing --mine cleanup: unable to identify the originating Rex pane ($REX_BLOCK). Pass explicit block IDs or @aliases instead.",
    );
  }
  if (isRemoteServer && !isSameLocalInstance && !opts.onlyMine && (!opts.blockIds || opts.blockIds.length === 0)) {
    throw new Error(
      "Remote close requires explicit block IDs / @aliases or `onlyMine: true` (`--mine`) so panes owned by other callers are not closed.",
    );
  }

  const active = listActiveLeases(
    {
      serverInstanceId: who.instance_id,
      ownerBlockId: opts.onlyMine ? callerBlockId! : undefined,
    },
    env,
  );
  const aliases = listPaneAliases({ serverInstanceId: who.instance_id }, env);

  const resolveInputTarget = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.startsWith("@")) {
      const want = normalizeAliasName(trimmed);
      const hit = aliases.find((a) => a.alias === want);
      return hit ? hit.blockId : trimmed;
    }
    const bareHit = aliases.find((a) => a.alias === trimmed.toLowerCase());
    return bareHit ? bareHit.blockId : trimmed;
  };

  const targets = opts.blockIds?.length
    ? opts.blockIds.map((raw) => {
        const bid = resolveInputTarget(raw);
        return {
          blockId: bid,
          lease: active.find((l) => l.blockId === bid) ?? null,
        };
      })
    : active
        .filter((l) => Boolean(l.blockId))
        .map((l) => ({ blockId: l.blockId!, lease: l }));

  const closedBlocks: string[] = [];
  const alreadyClosedBlocks: string[] = [];
  const skipped: Array<{ blockId: string; reason: string }> = [];

  for (const item of targets) {
    const { blockId, lease } = item;
    if (localSelfBlockId && blockId === localSelfBlockId) {
      skipped.push({
        blockId,
        reason: "Refusing to close caller's own active Rex pane",
      });
      continue;
    }
    if (!lease) {
      skipped.push({
        blockId,
        reason: "Refusing to close unleased pane (not spawned by rex-agents in this server instance)",
      });
      continue;
    }
    if (lease.status === "needs_human" && !opts.includeNeedsHuman) {
      skipped.push({
        blockId,
        reason: "Pane is marked needs_human for inspection; close manually in Rex or pass --include-needs-human",
      });
      continue;
    }

    try {
      const proc = rex.getBlockProcess(blockId);
      const cleanlyExitedWithNoReplacement =
        proc.last_exit !== null &&
        proc.last_exit !== undefined &&
        !proc.foreground &&
        !proc.child;
      if (!lease.spawnedPid && !cleanlyExitedWithNoReplacement) {
        skipped.push({
          blockId,
          reason: `Lease ${lease.leaseId} has no recorded spawnedPid to verify the running process; preserving pane`,
        });
        continue;
      }
      if (isRemoteServer) {
        if (lease.spawnedPid) {
          const pidStillPresent =
            proc.foreground?.pid === lease.spawnedPid ||
            proc.child?.pid === lease.spawnedPid ||
            (proc.ancestors ?? []).some((a) => a.pid === lease.spawnedPid);
          if (!pidStillPresent && !cleanlyExitedWithNoReplacement) {
            skipped.push({
              blockId,
              reason: `Original spawned remote process (PID ${lease.spawnedPid}) is no longer present or could not be verified; preserving pane`,
            });
            continue;
          }
        }
      } else if (
        lease.spawnedPid &&
        proc.foreground?.pid &&
        proc.foreground.pid !== lease.spawnedPid &&
        !isProcessInstanceAlive(lease.spawnedPid, lease.spawnedStartSig)
      ) {
        skipped.push({
          blockId,
          reason: `Original spawned process (PID ${lease.spawnedPid}) was replaced by PID ${proc.foreground.pid}; preserving pane`,
        });
        continue;
      }
      if (opts.skipIfBusy && !cleanlyExitedWithNoReplacement) {
        const statusRecords = rex.getBlockProgramStatus(blockId);
        const st = evaluateProgramStatusTree(statusRecords, proc.foreground?.pid ?? lease.spawnedPid);
        if (st.rootState === "working" || st.isBlocked || st.activeChildTasks.length > 0) {
          skipped.push({
            blockId,
            reason: `Pane is currently busy (${st.rootState}${st.activeChildTasks.length > 0 ? `, ${st.activeChildTasks.length} active child task(s)` : ""}); preserving pane`,
          });
          continue;
        }
        const effectiveRegistry =
          opts.registry ?? new AdapterRegistry(undefined, { loadUserDeclarative: false });
        const adapter = effectiveRegistry.get(lease.harness);
        if (adapter) {
          const screen = rex.captureBlock(blockId, { trim: true, maxChars: 6000 });
          const modes = rex.getBlockModes(blockId);
          const classified = adapter.classifyScreen(screen, modes);
          if (
            classified.state === "working" ||
            classified.state === "dialog_blocked" ||
            classified.hasUnsentDraft
          ) {
            const detail = classified.hasUnsentDraft
              ? "unsent draft in composer"
              : `${classified.state}${classified.reason ? `: ${classified.reason}` : ""}`;
            skipped.push({
              blockId,
              reason: `Pane is currently busy (${detail}); preserving pane`,
            });
            continue;
          }
        }
      }
      rex.closeBlock(blockId);
      closedBlocks.push(blockId);
      await updateLease(lease.leaseId, { status: "released" }, env);
      await removeAliasesForBlock(blockId, who.instance_id, env);
      removeAccountBinding(blockId, env);
    } catch (err: unknown) {
      if (isConfirmedBlockMissingError(err)) {
        await updateLease(lease.leaseId, { status: "released" }, env);
        await removeAliasesForBlock(blockId, who.instance_id, env);
        removeAccountBinding(blockId, env);
        alreadyClosedBlocks.push(blockId);
        skipped.push({
          blockId,
          reason: `Already closed: ${formatSanitizedError(err, true)}`,
        });
      } else {
        skipped.push({
          blockId,
          reason: `Transient error inspecting/closing pane (lease and alias retained): ${formatSanitizedError(err, true)}`,
        });
      }
    }
  }

  return { closedBlocks, alreadyClosedBlocks, skipped };
}
