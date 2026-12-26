import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import { foldersOf } from "../core/accounts.js";
import { claudeConversationOf } from "../core/claude-note.js";
import {
  claudeScrollFrame,
  isShellProcessName,
  isSshForeground,
  matchesActiveBinaryOverride,
  matchesPeerRequestTurn,
  matchProcessInHierarchy,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
  screenTail,
} from "./helpers.js";
import type {
  BlockInspectionSnapshot,
  DetectedHarness,
  HarnessAdapter,
  HeadlessExecOptions,
  HeadlessExecPlan,
  InteractiveLaunchOptions,
  InteractiveLaunchPlan,
  NormalizedTurn,
  ScreenClassification,
  TranscriptReadResult,
  TranscriptRef,
} from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function getClaudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  // The home folder is the one the caller's environment names, as everywhere else that asks about accounts.
  const base = env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude");
  return join(base, "projects");
}

function encodeClaudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function findClaudeTranscriptByUuid(sessionUuid: string, cwd?: string, env?: NodeJS.ProcessEnv): {
  foundPath?: string;
  expectedPath: string;
} {
  const projectsRoot = getClaudeProjectsDir(env);
  const expectedDir = join(projectsRoot, encodeClaudeProjectSlug(cwd || process.cwd()));
  const expectedPath = join(expectedDir, `${sessionUuid}.jsonl`);
  if (existsSync(expectedPath)) {
    return { foundPath: expectedPath, expectedPath };
  }
  if (existsSync(projectsRoot)) {
    try {
      for (const sub of readdirSync(projectsRoot)) {
        const candidate = join(projectsRoot, sub, `${sessionUuid}.jsonl`);
        if (existsSync(candidate)) {
          return { foundPath: candidate, expectedPath };
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return { expectedPath };
}

export function extractResumeUuidFromCommand(cmd?: readonly string[]): string | undefined {
  if (!cmd) return undefined;
  // A fork is a new conversation: the one it resumes is the one it was copied from, not the one it writes. Its
  // own id is the one it was given, and not known from the command when it was given none.
  const fork = cmd.includes("--fork-session");
  const names = fork ? ["--session-id"] : ["--resume", "-r", "--session-id"];
  const joined = fork ? /^--session-id=([0-9a-f-]{36})$/i : /^--(?:resume|session-id)=([0-9a-f-]{36})$/i;
  for (let i = 0; i < cmd.length; i++) {
    const arg = cmd[i] ?? "";
    if (names.includes(arg) && i + 1 < cmd.length) {
      const next = cmd[i + 1] ?? "";
      if (UUID_RE.test(next)) return next;
    }
    const eq = arg.match(joined);
    if (eq?.[1]) return eq[1];
  }
  return undefined;
}

function extractTextBlocks(content: unknown): { text: string; isToolOnly: boolean } {
  if (typeof content === "string") {
    return { text: content.replace(SYSTEM_REMINDER_RE, "").trim(), isToolOnly: false };
  }
  if (!Array.isArray(content)) return { text: "", isToolOnly: false };
  const textParts: string[] = [];
  let sawToolResultOrUse = false;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const block = b as { type?: string; text?: string };
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = block.text.replace(SYSTEM_REMINDER_RE, "").trim();
      if (cleaned) textParts.push(cleaned);
    } else if (block.type === "tool_result" || block.type === "tool_use") {
      sawToolResultOrUse = true;
    }
  }
  return {
    text: textParts.join("\n\n").trim(),
    isToolOnly: textParts.length === 0 && sawToolResultOrUse,
  };
}

export const claudeAdapter: HarnessAdapter = {
  id: "claude",
  displayName: "Claude Code",
  aliases: ["claude-code"],
  testedVersions: "2.1.x",
  capabilities: {
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "jsonl",
    osc7501Support: "native",
    sameCwdDisambiguation: "exact",
    enforcesReadOnlyFlags: true,
    enforcesSubagentFlags: true,
    dangerousMode: {
      supported: true,
      enforced: true,
      interactiveFlags: ["--dangerously-skip-permissions"],
      headlessFlags: ["--dangerously-skip-permissions"],
      summary: "Bypasses all interactive tool and permission prompts (`--dangerously-skip-permissions`).",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_CLAUDE",
    },
    subagents: {
      supported: true,
      callerDelegationHint:
        "Use Claude Code's built-in `Agent` tool (`subagent_type: \"general-purpose\"`) to run `rex-agents ask` or `rex-agents fanout` when you want an isolated worker context.",
      calleeEncourageHint:
        "You may fan out foreground read-only `Agent` subagents to inspect multiple modules in parallel; wait for all subagents to return before ending your turn.",
      calleeForbidHint:
        "Do NOT invoke the `Agent` or `Task` subagent tools during this request.",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    if (isSshForeground(snapshot.process)) {
      const st = evaluateProgramStatusTree(snapshot.statusRecords);
      if (st.effectiveApp === "claude-code") {
        return {
          adapterId: "claude",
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
        tokens.some((t) => t === "claude" || t.endsWith("/claude")) ||
        matchesActiveBinaryOverride(entry, snapshot, "claude", "CLAUDE_CLI_PATH"),
    );
    if (!hit) return null;

    const matchingResume = snapshot.resumeRecords.find(
      (r) => (!r.owner?.pid || r.owner.pid === hit.pid) && (r.rule === "claude" || r.program === "claude"),
    );
    // Claude's own note for this program comes first: it names the conversation on the screen now, also after
    // the conversation was changed inside the program, and also where Claude tells the terminal nothing.
    const noted = snapshot.isRemoteHost ? null : claudeConversationOf(hit.pid, foldersOf("claude", snapshot.env ?? process.env));
    const sessionUuid =
      noted ??
      (snapshot.registration?.harness === "claude"
        ? snapshot.registration.sessionId
        : extractResumeUuidFromCommand(matchingResume?.command));

    return {
      adapterId: "claude",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
      sessionUuid,
      ...(noted ? { sessionNoted: true } : {}),
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["claude"],
      envOverrideVar: "CLAUDE_CLI_PATH",
      env,
    });
  },

  resolveTranscript(snapshot, detected, opts): TranscriptRef {
    if (detected.isRemoteSsh) {
      return {
        adapterId: "claude",
        status: "unavailable",
        confidence: "none",
        evidence: "remote_ssh_pane",
      };
    }

    const changed = detected.sessionNoted === true && snapshot.registration?.sessionId !== detected.sessionUuid;
    if (!changed && snapshot.registration?.harness === "claude" && snapshot.registration.transcriptPath) {
      const exists = existsSync(snapshot.registration.transcriptPath);
      return {
        adapterId: "claude",
        status: exists ? "ready" : "pending_first_turn",
        confidence: "exact",
        evidence: "session_registry",
        sessionId: snapshot.registration.sessionId,
        path: snapshot.registration.transcriptPath,
      };
    }

    if (detected.sessionUuid) {
      const cwd = snapshot.process.foreground?.cwd || process.cwd();
      const { foundPath, expectedPath } = findClaudeTranscriptByUuid(
        detected.sessionUuid,
        cwd,
        opts?.env,
      );
      return {
        adapterId: "claude",
        status: foundPath ? "ready" : "pending_first_turn",
        confidence: "exact",
        evidence: detected.sessionNoted ? "claude_session_note" : "osc7577_resume_uuid",
        sessionId: detected.sessionUuid,
        path: foundPath ?? expectedPath,
      };
    }

    return {
      adapterId: "claude",
      status: "unavailable",
      confidence: "none",
      evidence: "missing_session_uuid",
    };
  },

  readTranscript(ref, opts): TranscriptReadResult {
    if (!ref.path || !existsSync(ref.path)) {
      return {
        cursor: { lineCount: 0, byteSize: 0 },
        turns: [],
        isIdle: true,
        hasPendingSubagents: false,
        matchedRequestTurnSeen: false,
      };
    }

    const raw = readFileSync(ref.path, "utf8");
    const st = statSync(ref.path);
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const prevLineCount = Number(opts?.sinceCursor?.lineCount ?? 0);

    const turns: NormalizedTurn[] = [];
    let lastStopReason: string | null = null;
    let currentAssistantChunks: string[] = [];
    let currentAssistantTs: string | undefined;
    let turnIdx = 0;

    let matchedRequestTurnSeen = false;
    let collectingForRequest = false;
    let replyChunksForRequest: string[] = [];
    let replyFinalized = false;

    const flushAssistant = (isFinal: boolean) => {
      if (currentAssistantChunks.length > 0) {
        turns.push({
          index: turnIdx++,
          role: "assistant",
          text: currentAssistantChunks.join("\n\n"),
          timestamp: currentAssistantTs,
          isFinalAnswer: isFinal,
        });
        currentAssistantChunks = [];
      }
    };

    lines.forEach((line, idx) => {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (rec.isSidechain === true) return;
      const rtype = rec.type;
      const msg = (rec.message && typeof rec.message === "object" ? rec.message : {}) as Record<
        string,
        unknown
      >;

      if (rtype === "user") {
        const { text, isToolOnly } = extractTextBlocks(msg.content);
        if (isToolOnly || !text) return;
        flushAssistant(lastStopReason === "end_turn");
        lastStopReason = "user_pending";
        turns.push({
          index: turnIdx++,
          role: "user",
          text,
          timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
        });

        if (opts?.requestId && idx >= prevLineCount && matchesPeerRequestTurn(text, opts.requestId)) {
          matchedRequestTurnSeen = true;
          collectingForRequest = true;
          replyChunksForRequest = [];
          replyFinalized = false;
        } else if (collectingForRequest) {
          // A newer user turn arrived after our request.
          collectingForRequest = false;
        }
      } else if (rtype === "assistant") {
        const stopReason = typeof msg.stop_reason === "string" ? msg.stop_reason : null;
        if (stopReason) lastStopReason = stopReason;
        const { text } = extractTextBlocks(msg.content);
        if (text) {
          currentAssistantChunks.push(text);
          currentAssistantTs = typeof rec.timestamp === "string" ? rec.timestamp : currentAssistantTs;
          if (collectingForRequest) {
            // Only keep text blocks from the final end_turn cycle; reset if tool_use preceded more text.
            if (stopReason === "tool_use") {
              replyChunksForRequest = [];
            } else {
              replyChunksForRequest.push(text);
            }
          }
        }
        if (collectingForRequest && stopReason === "end_turn" && replyChunksForRequest.length > 0) {
          replyFinalized = true;
        }
      }
    });

    flushAssistant(lastStopReason === "end_turn");

    const maxTurns = opts?.maxTurns ?? 20;
    const slicedTurns = turns.length > maxTurns ? turns.slice(-maxTurns) : turns;
    const isIdle = lastStopReason === null || lastStopReason === "end_turn";
    const matchedReplyFinalized =
      matchedRequestTurnSeen && replyFinalized && replyChunksForRequest.length > 0;

    return {
      cursor: { lineCount: lines.length, byteSize: st.size },
      turns: slicedTurns,
      isIdle,
      hasPendingSubagents: false,
      matchedRequestTurnSeen,
      matchedReplyFinalized,
      matchedReplyMarkdown: matchedReplyFinalized ? replyChunksForRequest.join("\n\n") : undefined,
    };
  },

  classifyScreen(screenText: string): ScreenClassification {
    // A draft with more rows than the box shows: the prompt's own row stands above it, out of sight.
    const scrolled = claudeScrollFrame(screenText.split(/\r?\n/));
    const tail = screenTail(screenText, 20, scrolled?.top);
    if (
      /Do you trust the files in this folder\?|Quick safety check|Choose the text style|Press Enter to continue|Allow .* to|Yes, proceed|Enter to confirm/i.test(
        tail,
      )
    ) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "interactive_confirmation_dialog" };
    }
    if (/esc to interrupt/i.test(tail)) {
      return { state: "working", hasUnsentDraft: false };
    }
    if (scrolled) return { state: "ready", hasUnsentDraft: true };
    const promptLine = tail
      .split(/\r?\n/)
      .reverse()
      .find((ln) => /^\s*❯(?:\s|\u00a0|$)/.test(ln) && !/^\s*❯[\s\u00a0]*(?:\d+\.\s+|✔)/.test(ln));
    if (promptLine !== undefined) {
      const afterPrompt = promptLine.replace(/^\s*❯[\s\u00a0]*/, "").trim();
      const isPlaceholder = /^Try\s+[""]/i.test(afterPrompt);
      return {
        state: "ready",
        hasUnsentDraft: afterPrompt.length > 0 && !isPlaceholder,
      };
    }
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Claude Code (`claude`) binary not found");
    const sessionUuid = opts.sessionUuid ?? randomUUID();
    const args: string[] = [...bin.prefixArgs, ...(opts.forkOf ? ["--resume", opts.forkOf, "--fork-session"] : []), "--session-id", sessionUuid];
    if (opts.effort) args.push("--effort", opts.effort);
    if (opts.model) args.push("--model", opts.model);

    let readOnlyEnforced = false;
    let subagentPolicyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    const disallowed: string[] = [];

    if (opts.permissionProfile === "read-only") {
      args.push("--permission-mode", "plan");
      disallowed.push("Edit", "Write", "NotebookEdit");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "claude",
        defaultFlags: this.capabilities.dangerousMode?.interactiveFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    if (opts.subagentPolicy === "forbid") {
      disallowed.push("Agent", "Task");
      subagentPolicyEnforced = true;
    }
    // Each rule that was passed on is a word of its own: one in brackets can hold commas and spaces. The list is
    // the last thing said, so no word after it is taken for a tool.
    const more = [...new Set(opts.disallowedTools ?? [])].filter((tool) => tool && !tool.startsWith("-") && !disallowed.includes(tool));
    if (disallowed.length > 0 || more.length > 0) {
      args.push("--disallowedTools", ...(disallowed.length > 0 ? [disallowed.join(",")] : []), ...more);
    }

    return {
      command: [bin.executable, ...args],
      sessionUuid,
      readOnlyEnforced,
      subagentPolicyEnforced,
      dangerousModeApplied,
      dangerousFlagsUsed,
    };
  },

  buildHeadlessExec(opts: HeadlessExecOptions): HeadlessExecPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Claude Code (`claude`) binary not found");

    const args: string[] = [...bin.prefixArgs, "-p", "--output-format", "json"];
    if (opts.sessionUuid) args.push("--session-id", opts.sessionUuid);
    if (opts.effort) args.push("--effort", opts.effort);
    if (opts.model) args.push("--model", opts.model);

    let readOnlyEnforced = false;
    let subagentPolicyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    const disallowed: string[] = [];

    if (opts.permissionProfile === "read-only") {
      args.push("--permission-mode", "plan");
      disallowed.push("Edit", "Write", "NotebookEdit");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "claude",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    if (opts.subagentPolicy === "forbid") {
      disallowed.push("Agent", "Task");
      subagentPolicyEnforced = true;
    }
    if (disallowed.length > 0) {
      args.push("--disallowedTools", disallowed.join(","));
    }

    return {
      executable: bin.executable,
      args,
      stdinPrompt: opts.prompt,
      cwd: opts.cwd,
      readOnlyEnforced,
      subagentPolicyEnforced,
      dangerousModeApplied,
      dangerousFlagsUsed,
      parseOutput(stdout, stderr, exitCode) {
        const trimmed = stdout.trim();
        try {
          const parsed = JSON.parse(trimmed) as {
            result?: string;
            is_error?: boolean;
            session_id?: string;
          };
          if (parsed && typeof parsed.result === "string") {
            return {
              ok: exitCode === 0 && !parsed.is_error,
              replyMarkdown: parsed.result,
              sessionId: parsed.session_id,
              error: parsed.is_error ? parsed.result : undefined,
            };
          }
        } catch {
          // Fall back to plain stdout if JSON envelope was not emitted.
        }
        return {
          ok: exitCode === 0 && trimmed.length > 0,
          replyMarkdown: trimmed,
          error: exitCode !== 0 ? stderr.trim() || `claude exited with ${exitCode}` : undefined,
        };
      },
    };
  },
};
