import { matchProcessInHierarchy, resolveHarnessBinary } from "./helpers.js";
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
 * Aider (`aider`) reference adapter.
 *
 * Demonstrates honest capability declarations for a classic CLI agent without
 * OSC 7501 or per-pane JSONL transcripts:
 * - Disables auto-commits (`--no-auto-commits`) by default on spawned/headless runs.
 * - Uses `--message` + `--yes-always` + isolated chat history in headless mode.
 */
export const aiderAdapter: HarnessAdapter = {
  id: "aider",
  displayName: "Aider",
  aliases: ["aider-chat"],
  testedVersions: "0.75+",
  capabilities: {
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "shared_markdown",
    osc7501Support: "none",
    sameCwdDisambiguation: "none",
    enforcesReadOnlyFlags: false,
    enforcesSubagentFlags: true,
    subagents: {
      supported: false,
      callerDelegationHint: "Aider does not have native subagents; run `rex-agents` via shell commands.",
      calleeEncourageHint: "",
      calleeForbidHint: "",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    const hit = matchProcessInHierarchy(snapshot.process, (tokens) =>
      tokens.some((t) => t === "aider" || t.endsWith("/aider")),
    );
    if (!hit) return null;
    return {
      adapterId: "aider",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["aider"],
      envOverrideVar: "AIDER_CLI_PATH",
      env,
    });
  },

  resolveTranscript(): TranscriptRef {
    return {
      adapterId: "aider",
      status: "unavailable",
      confidence: "none",
      evidence: "shared_markdown_history_has_no_pane_isolation",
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
    const tail = screenText.split(/\r?\n/).slice(-12).join("\n");
    if (/\(Y\)es\/\(N\)o/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "yes_no_prompt" };
    }
    const promptLine = tail.split(/\r?\n/).find((ln) => /^(?:ask|code|architect)?>\s*/i.test(ln.trim()));
    if (promptLine !== undefined) {
      const after = promptLine.trim().replace(/^(?:ask|code|architect)?>\s*/i, "");
      return { state: "ready", hasUnsentDraft: after.length > 0 };
    }
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Aider (`aider`) binary not found");
    const args: string[] = [...bin.prefixArgs, "--no-auto-commits"];
    if (opts.model) args.push("--model", opts.model);
    if (opts.permissionProfile === "read-only") {
      args.push("--chat-mode", "ask");
    }
    return {
      command: [bin.executable, ...args],
      readOnlyEnforced: false,
      subagentPolicyEnforced: true,
    };
  },

  buildHeadlessExec(opts: HeadlessExecOptions): HeadlessExecPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Aider (`aider`) binary not found");
    const args: string[] = [
      ...bin.prefixArgs,
      "--no-auto-commits",
      "--no-pretty",
      "--no-stream",
      "--restore-chat-history",
      "false",
      "--chat-mode",
      "ask",
    ];
    if (opts.model) args.push("--model", opts.model);
    args.push("--message", opts.prompt);

    return {
      executable: bin.executable,
      args,
      cwd: opts.cwd,
      readOnlyEnforced: false,
      subagentPolicyEnforced: true,
      parseOutput(stdout, stderr, exitCode) {
        const reply = stdout.trim();
        return {
          ok: exitCode === 0 && reply.length > 0,
          replyMarkdown: reply,
          error: exitCode !== 0 ? stderr.trim() || `aider exited with ${exitCode}` : undefined,
        };
      },
    };
  },
};
