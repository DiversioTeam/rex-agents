import {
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
 * Aider (`aider`) reference adapter.
 *
 * Demonstrates honest capability declarations for a classic CLI agent without
 * OSC 7501 or per-pane JSONL transcripts:
 * - Disables auto-commits (`--no-auto-commits`) by default on spawned/headless runs.
 * - Uses `--message` + `--yes-always` + isolated chat history in headless mode.
 */
function aiderComposer(screen: string) {
  const lines = screen.trimEnd().split(/\r?\n/);
  const prompt = /^(?:ask|code|architect|aider)?> ?/i;
  let first = lines.length;
  while (first && prompt.test(lines[first - 1]!)) first--;
  if (first === lines.length) return { text: "", outside: screen };
  // Aider repeats the active mode on every continuation, including lines
  // containing Markdown quotes and blank ones (seen in 0.86.2: `ask> > quoted`,
  // then `ask>`). So bare quotes before a named editor are history, and so is
  // the bare `>` between two paragraphs of a quote, which Rex gives without
  // its trailing space. Keep bare-mode and interleaved rows as possible drafts:
  // in bare mode a quote and a continuation look the same.
  const mode = /^(?:ask|code|architect|aider)>/i.exec(lines.at(-1)!)?.[0];
  if (mode) {
    let start = lines.length - 1;
    while (start > first && lines[start - 1]!.startsWith(mode)) start--;
    if (lines.slice(first, start).every(row => row === ">" || row.startsWith("> "))) first = start;
  }
  return {
    text: lines.slice(first).map(row => row.replace(prompt, "")).join("\n"),
    outside: lines.slice(0, first).join("\n"),
  };
}

export const aiderAdapter: HarnessAdapter = {
  id: "aider",
  displayName: "Aider",
  aliases: ["aider-chat"],
  testedVersions: "0.75+",
  capabilities: {
    effortLevels: ["low", "medium", "high"],
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "shared_markdown",
    osc7501Support: "none",
    sameCwdDisambiguation: "none",
    enforcesReadOnlyFlags: false,
    enforcesSubagentFlags: true,
    dangerousMode: {
      supported: true,
      enforced: true,
      interactiveFlags: ["--yes-always"],
      headlessFlags: ["--yes-always"],
      summary: "Auto-confirms all edit, shell, and file prompts (`--yes-always`).",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_AIDER",
    },
    subagents: {
      supported: false,
      callerDelegationHint: "Aider does not have native subagents; run `rex-agents` via shell commands.",
      calleeEncourageHint: "",
      calleeForbidHint: "",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    const hit = matchProcessInHierarchy(
      snapshot.process,
      (tokens, entry) =>
        tokens.some((t) => t === "aider" || t.endsWith("/aider")) ||
        matchesActiveBinaryOverride(entry, snapshot, "aider", "AIDER_CLI_PATH"),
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

  readComposer: aiderComposer,
  classifyScreen(screenText: string): ScreenClassification {
    const tail = screenText.trimEnd().split(/\r?\n/).slice(-12).join("\n");
    if (/\(Y\)es\/\(N\)o/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "yes_no_prompt" };
    }
    const editor = aiderComposer(screenText);
    if (editor.outside !== screenText) return { state: "ready", hasUnsentDraft: !!editor.text };
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Aider (`aider`) binary not found");
    const args: string[] = [...bin.prefixArgs, "--no-auto-commits", "--no-show-release-notes"];
    if (opts.model) args.push("--model", opts.model);
    if (opts.effort) args.push("--reasoning-effort", opts.effort);
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("--chat-mode", "ask");
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "aider",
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
      subagentPolicyEnforced: true,
      dangerousModeApplied,
      dangerousFlagsUsed,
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
      "--no-restore-chat-history",
    ];
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("--chat-mode", "ask");
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "aider",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    if (opts.model) args.push("--model", opts.model);
    if (opts.effort) args.push("--reasoning-effort", opts.effort);
    args.push("--message", opts.prompt);

    return {
      executable: bin.executable,
      args,
      cwd: opts.cwd,
      readOnlyEnforced: false,
      subagentPolicyEnforced: true,
      dangerousModeApplied,
      dangerousFlagsUsed,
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
