import { spawnSync } from "node:child_process";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  compareSemverDesc,
  isSshForeground,
  matchesActiveBinaryOverride,
  matchProcessInHierarchy,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
} from "./helpers.js";
import type {
  BlockInspectionSnapshot,
  DetectedHarness,
  HarnessAdapter,
  HeadlessExecOptions,
  HeadlessExecPlan,
  InteractiveLaunchOptions,
  InteractiveLaunchPlan,
  ScreenClassification,
  TranscriptReadResult,
  TranscriptRef,
} from "./types.js";

/**
 * OpenCode (`opencode`) built-in adapter.
 * Uses `opencode run --format json` for structured headless execution and
 * file-drop reply synchronization in interactive TUI mode.
 */
export const opencodeAdapter: HarnessAdapter = {
  id: "opencode",
  displayName: "OpenCode",
  aliases: ["opencode-ai"],
  testedVersions: "0.1.x+",
  capabilities: {
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "none",
    osc7501Support: "native",
    sameCwdDisambiguation: "heuristic",
    enforcesReadOnlyFlags: false,
    enforcesSubagentFlags: false,
    dangerousMode: {
      supported: true,
      enforced: false,
      interactiveFlags: [],
      headlessFlags: [],
      summary:
        "Headless OpenCode 1.4.0+ uses --dangerously-skip-permissions. Older or unknown versions and interactive panes use config or an override.",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_OPENCODE",
    },
    subagents: {
      supported: true,
      callerDelegationHint:
        "Use OpenCode's task/subagent delegation for slow `rex-agents ask` or `rex-agents fanout` consultations.",
      calleeEncourageHint:
        "You may delegate read-only sub-tasks internally and synthesize them before finishing.",
      calleeForbidHint:
        "Do NOT spawn sub-tasks; answer directly.",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    if (isSshForeground(snapshot.process)) {
      const st = evaluateProgramStatusTree(snapshot.statusRecords);
      if (st.effectiveApp === "opencode") {
        return {
          adapterId: "opencode",
          harnessPid: snapshot.process.foreground?.pid ?? 0,
          isForegroundItself: true,
          isRemoteSsh: true,
        };
      }
      return null;
    }

    const hit = matchProcessInHierarchy(
      snapshot.process,
      (tokens, entry) =>
        tokens.some((t) => t === "opencode" || t.endsWith("/opencode")) ||
        matchesActiveBinaryOverride(entry, snapshot, "opencode", "OPENCODE_CLI_PATH"),
    );
    if (!hit) return null;

    const resumeRec = snapshot.resumeRecords.find((r) => r.program === "opencode");
    const cmd = resumeRec?.command ?? [];
    const sIdx = cmd.indexOf("--session");
    const sessionUuid = sIdx !== -1 ? cmd[sIdx + 1] : undefined;

    return {
      adapterId: "opencode",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
      sessionUuid,
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["opencode"],
      envOverrideVar: "OPENCODE_CLI_PATH",
      env,
    });
  },

  resolveTranscript(): TranscriptRef {
    return {
      adapterId: "opencode",
      status: "unavailable",
      confidence: "none",
      evidence: "sqlite_store_uses_reply_file_contract",
    };
  },

  readTranscript(): TranscriptReadResult {
    return {
      cursor: {},
      turns: [],
      isIdle: true,
      hasPendingSubagents: false,
    };
  },

  classifyScreen(screenText: string): ScreenClassification {
    const tail = screenText.split(/\r?\n/).slice(-18).join("\n");
    if (/Allow|Permission|Confirm/i.test(tail) && /\[y\/n\]|Enter/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false };
    }
    if (tail.trim().length > 0) return { state: "ready", hasUnsentDraft: false };
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("OpenCode (`opencode`) binary not found");
    const args: string[] = [...bin.prefixArgs];
    if (opts.model) args.push("--model", opts.model);
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "opencode",
        defaultFlags: this.capabilities.dangerousMode?.interactiveFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    return {
      command: [bin.executable, ...args],
      readOnlyEnforced: false,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
    };
  },

  buildHeadlessExec(opts: HeadlessExecOptions): HeadlessExecPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("OpenCode (`opencode`) binary not found");
    const args: string[] = [...bin.prefixArgs, "run", "--format", "json"];
    if (opts.model) args.push("--model", opts.model);
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "opencode",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      dangerousFlagsUsed = resolved.flags;
      if (resolved.source === "default") {
        const probe = spawnSync(bin.executable, [...bin.prefixArgs, "--version"], {
          env: opts.env, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
        });
        const version = probe.stdout?.trim().match(/^v?(\d+\.\d+\.\d+)$/)?.[1];
        if (probe.status === 0 && version && compareSemverDesc(version, "1.4.0") <= 0) {
          dangerousFlagsUsed = ["--dangerously-skip-permissions"];
        }
      }
      args.push(...dangerousFlagsUsed);
      dangerousModeApplied = dangerousFlagsUsed.length > 0;
    }
    const deliveredPrompt =
      opts.permissionProfile === "read-only"
        ? `READ-ONLY REQUEST: Inspect and answer only. Do NOT edit, stage, commit, delete repository files, or run mutating commands.\n\n${opts.prompt}`
        : opts.prompt;
    args.push(deliveredPrompt);

    return {
      executable: bin.executable,
      args,
      cwd: opts.cwd,
      readOnlyEnforced: false,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
      parseOutput(stdout, stderr, exitCode) {
        const textChunks: string[] = [];
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as { type?: string; part?: { text?: string }; text?: string };
            if (typeof ev.part?.text === "string") textChunks.push(ev.part.text);
            else if (typeof ev.text === "string") textChunks.push(ev.text);
          } catch {
            // Non-JSON line.
          }
        }
        const reply = textChunks.join("").trim() || stdout.trim();
        return {
          ok: exitCode === 0 && reply.length > 0,
          replyMarkdown: reply,
          error: exitCode !== 0 ? stderr.trim() || `opencode exited with ${exitCode}` : undefined,
        };
      },
    };
  },
};
