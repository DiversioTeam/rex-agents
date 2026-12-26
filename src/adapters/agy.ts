import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripTerminalControls } from "../security/redact.js";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  isSshForeground,
  listOpenFilesForProcessTree,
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

function getAgyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(homedir(), ".gemini", "antigravity-cli");
}

function extractConversationUuidFromCommand(cmd?: readonly string[]): string | undefined {
  if (!cmd) return undefined;
  for (let i = 0; i < cmd.length; i++) {
    const arg = cmd[i] ?? "";
    if (arg === "--conversation" && i + 1 < cmd.length && UUID_RE.test(cmd[i + 1] ?? "")) {
      return cmd[i + 1];
    }
    const eq = arg.match(/^--conversation=([0-9a-f-]{36})$/i);
    if (eq?.[1]) return eq[1];
  }
  return undefined;
}

export const agyAdapter: HarnessAdapter = {
  id: "agy",
  displayName: "Antigravity CLI",
  aliases: ["antigravity", "antigravity-cli"],
  testedVersions: "1.5.x - 1.6.x",
  capabilities: {
    effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "dual_jsonl",
    osc7501Support: "native",
    hidesHtmlComments: true,
    sameCwdDisambiguation: "exact",
    enforcesReadOnlyFlags: true,
    enforcesSubagentFlags: false,
    dangerousMode: {
      supported: true,
      enforced: true,
      interactiveFlags: ["--dangerously-skip-permissions"],
      headlessFlags: ["--dangerously-skip-permissions"],
      summary: "Auto-approves all tool permission requests without prompting (`--dangerously-skip-permissions`).",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_AGY",
    },
    subagents: {
      supported: true,
      callerDelegationHint:
        "Use `invoke_subagent` with `TypeName: \"self\"` (NEVER `TypeName: \"research\"`, which lacks `run_command`) or run `rex-agents` asynchronously with `WaitMsBeforeAsync: 10000, NotificationTimeoutSeconds: 300` and wait for reactive wakeup.",
      calleeEncourageHint:
        "You may spawn read-only `research` subagents via `invoke_subagent` to explore files in parallel; synthesize their responses before finishing.",
      calleeForbidHint:
        "Do NOT call `invoke_subagent` or `run_workflow`; answer directly in this conversation.",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    if (isSshForeground(snapshot.process)) {
      const st = evaluateProgramStatusTree(snapshot.statusRecords);
      if (st.effectiveApp === "antigravity") {
        return {
          adapterId: "agy",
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
        tokens.some((t) => t === "agy" || t.endsWith("/agy")) ||
        matchesActiveBinaryOverride(entry, snapshot, "agy", "AGY_CLI_PATH"),
    );
    if (!hit) return null;

    const resumeRec = snapshot.resumeRecords.find(
      (r) => (!r.owner?.pid || r.owner.pid === hit.pid) && (r.program === "agy" || r.rule?.startsWith("agy")),
    );
    const sessionUuid =
      snapshot.registration?.harness === "agy"
        ? snapshot.registration.sessionId
        : extractConversationUuidFromCommand(resumeRec?.command);

    return {
      adapterId: "agy",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
      sessionUuid,
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["agy"],
      envOverrideVar: "AGY_CLI_PATH",
      env,
    });
  },

  resolveTranscript(snapshot, detected, opts): TranscriptRef {
    if (detected.isRemoteSsh) {
      return {
        adapterId: "agy",
        status: "unavailable",
        confidence: "none",
        evidence: "remote_ssh_pane",
      };
    }

    const dataDir = getAgyDataDir(opts?.env);
    let convId = detected.sessionUuid;
    let evidence = convId ? "argv_or_registry_uuid" : "";

    if (!convId && detected.harnessPid > 0) {
      const openFiles = listOpenFilesForProcessTree(detected.harnessPid);
      for (const f of openFiles) {
        const m = f.match(/\/(?:presence|conversations)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:lock|db)/i);
        if (m?.[1]) {
          convId = m[1];
          evidence = "open_fd_conversation_db";
          break;
        }
      }
    }

    if (!convId) {
      return {
        adapterId: "agy",
        status: "unavailable",
        confidence: "none",
        evidence: "shared_server_or_unmapped_pid",
      };
    }

    const logDir = join(dataDir, "brain", convId, ".system_generated", "logs");
    const compactPath = join(logDir, "transcript.jsonl");
    const fullPath = join(logDir, "transcript_full.jsonl");
    const exists = existsSync(compactPath);

    return {
      adapterId: "agy",
      status: exists ? "ready" : "pending_first_turn",
      confidence: "exact",
      evidence,
      sessionId: convId,
      path: compactPath,
      secondaryPath: fullPath,
    };
  },

  readTranscript(ref, opts): TranscriptReadResult {
    if (!ref.path || !existsSync(ref.path)) {
      return {
        cursor: { lastStepIndex: -1, lineCount: 0 },
        turns: [],
        isIdle: true,
        hasPendingSubagents: false,
        matchedRequestTurnSeen: false,
      };
    }

    const raw = readFileSync(ref.path, "utf8");
    const st = statSync(ref.path);
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const prevStepIndex = Number(opts?.sinceCursor?.lastStepIndex ?? -1);

    // Older request records saved the compact path alone.
    const secondary = ref.secondaryPath ?? (/transcript\.jsonl$/.test(ref.path)
      ? ref.path.replace(/transcript\.jsonl$/, "transcript_full.jsonl") : undefined);
    let fullByStep: Map<number, Record<string, unknown>> | null = null;
    const loadFullRecord = (stepIndex: number): Record<string, unknown> | undefined => {
      if (!secondary || !existsSync(secondary)) return undefined;
      if (!fullByStep) {
        fullByStep = new Map();
        try {
          const fullLines = readFileSync(secondary, "utf8").split(/\r?\n/);
          for (const fl of fullLines) {
            if (!fl.trim()) continue;
            try {
              const obj = JSON.parse(fl) as Record<string, unknown>;
              if (typeof obj.step_index === "number") {
                fullByStep.set(obj.step_index, obj);
              }
            } catch {
              // Ignore partial line.
            }
          }
        } catch {
          // Ignore unreadable full log.
        }
      }
      return fullByStep.get(stepIndex);
    };

    const turns: NormalizedTurn[] = [];
    let turnIdx = 0;
    let lastStepIndex = -1;
    let lastStepWasTerminalPlanner = true;
    let pendingSubagentCount = 0;

    let matchedRequestTurnSeen = false;
    let collectingForRequest = false;
    let latestTerminalReplyForRequest: string | undefined;
    let requestPendingSubagents = 0;
    let requestFinalized = false;

    for (const line of lines) {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const stepIdx = typeof rec.step_index === "number" ? rec.step_index : -1;
      if (stepIdx > lastStepIndex) lastStepIndex = stepIdx;

      if (Array.isArray(rec.truncated_fields) && rec.truncated_fields.length > 0 && stepIdx >= 0) {
        const fullRec = loadFullRecord(stepIdx);
        if (fullRec) rec = fullRec;
      }

      const rtype = rec.type;
      const status = rec.status;
      const content = typeof rec.content === "string" ? rec.content.trim() : "";
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];

      if (rtype === "USER_INPUT") {
        lastStepWasTerminalPlanner = false;
        if (content.includes("<SYSTEM_MESSAGE>") && content.includes("subagent")) {
          pendingSubagentCount = Math.max(0, pendingSubagentCount - 1);
          if (collectingForRequest) {
            requestPendingSubagents = Math.max(0, requestPendingSubagents - 1);
          }
        }
        if (content && !content.startsWith("The following is a <SYSTEM_MESSAGE>")) {
          turns.push({
            index: turnIdx++,
            role: "user",
            text: content,
            timestamp: typeof rec.created_at === "string" ? rec.created_at : undefined,
          });
          if (opts?.requestId && stepIdx > prevStepIndex && matchesPeerRequestTurn(content, opts.requestId)) {
            matchedRequestTurnSeen = true;
            collectingForRequest = true;
            latestTerminalReplyForRequest = undefined;
            requestPendingSubagents = 0;
            requestFinalized = false;
          } else if (collectingForRequest) {
            collectingForRequest = false;
          }
        }
      } else if (rtype === "PLANNER_RESPONSE") {
        for (const tc of toolCalls) {
          if (tc && typeof tc === "object" && (tc as { name?: string }).name === "invoke_subagent") {
            pendingSubagentCount++;
            if (collectingForRequest) {
              requestPendingSubagents++;
            }
          }
        }
        const isTerminal = status === "DONE" && toolCalls.length === 0 && content.length > 0;
        lastStepWasTerminalPlanner = status === "DONE" && toolCalls.length === 0;
        if (isTerminal) {
          turns.push({
            index: turnIdx++,
            role: "assistant",
            text: content,
            timestamp: typeof rec.created_at === "string" ? rec.created_at : undefined,
            isFinalAnswer: true,
          });
          if (collectingForRequest) {
            latestTerminalReplyForRequest = content;
            requestFinalized = requestPendingSubagents === 0;
          }
        } else if (collectingForRequest) {
          requestFinalized = false;
        }
      } else {
        lastStepWasTerminalPlanner = false;
        if (collectingForRequest) {
          requestFinalized = false;
        }
      }
    }

    const maxTurns = opts?.maxTurns ?? 20;
    const matchedReplyFinalized =
      matchedRequestTurnSeen && requestFinalized && Boolean(latestTerminalReplyForRequest);
    return {
      cursor: { lastStepIndex, lineCount: lines.length, byteSize: st.size },
      turns: turns.length > maxTurns ? turns.slice(-maxTurns) : turns,
      isIdle: lastStepWasTerminalPlanner,
      hasPendingSubagents: pendingSubagentCount > 0,
      matchedRequestTurnSeen,
      matchedReplyFinalized,
      matchedReplyMarkdown: matchedReplyFinalized ? latestTerminalReplyForRequest : undefined,
    };
  },

  classifyScreen(screenText: string): ScreenClassification {
    const tail = screenTail(screenText, 20);
    if (
      /Do you trust the contents of this project|Yes, I trust this folder|↑\/↓ Navigate\s*·\s*enter Confirm/i.test(
        tail,
      )
    ) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "workspace_trust_dialog" };
    }
    if (/Allow this action\?|Approve command\?|Waiting for approval/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "permission_prompt" };
    }
    if (/esc to cancel/i.test(tail)) {
      return { state: "working", hasUnsentDraft: false };
    }
    const promptLine = tail
      .split(/\r?\n/)
      .reverse()
      .find((ln) => /^\s*>\s*/.test(ln) && !/^\s*>\s*(?:\d+\.\s+|Yes,|No,|Allow\b|Deny\b|Confirm\b)/i.test(ln));
    if (promptLine !== undefined) {
      const after = promptLine.replace(/^\s*>\s*/, "").trim();
      const isPlaceholder = /^Plan mode: research & plan only \(shift\+tab to cycle\)$|^Auto mode:|^Ask anything|^Type a message/i.test(after);
      return {
        state: "ready",
        hasUnsentDraft: after.length > 0 && !isPlaceholder,
      };
    }
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Antigravity CLI (`agy`) binary not found");
    const args: string[] = [...bin.prefixArgs];
    if (opts.sessionUuid) args.push(`--conversation=${opts.sessionUuid}`);
    if (opts.effort) args.push("--effort", opts.effort);
    if (opts.model) args.push("--model", opts.model);
    let readOnlyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("--mode", "plan");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "agy",
        defaultFlags: this.capabilities.dangerousMode?.interactiveFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    return {
      command: [bin.executable, ...args],
      sessionUuid: opts.sessionUuid,
      readOnlyEnforced,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
    };
  },

  buildHeadlessExec(opts: HeadlessExecOptions): HeadlessExecPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Antigravity CLI (`agy`) binary not found");
    const args: string[] = [...bin.prefixArgs, "--output-format", "json", "--input-format", "text"];
    if (opts.sessionUuid) args.push("--conversation", opts.sessionUuid);
    if (opts.effort) args.push("--effort", opts.effort);
    if (opts.model) args.push("--model", opts.model);
    let readOnlyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("--mode", "plan");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "agy",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    args.push("-p", opts.prompt);

    return {
      executable: bin.executable,
      args,
      cwd: opts.cwd,
      readOnlyEnforced,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
      parseOutput(stdout, stderr, exitCode) {
        const trimmed = stripTerminalControls(stdout).trim();
        try {
          const parsed = JSON.parse(trimmed) as {
            status?: string;
            response?: string;
            conversation_id?: string;
            error?: string;
          };
          if (parsed && typeof parsed.status === "string") {
            const replyMarkdown = typeof parsed.response === "string"
              ? stripTerminalControls(parsed.response).trim() : "";
            const error = parsed.status !== "SUCCESS" ? parsed.error || `agy status ${parsed.status}`
              : exitCode !== 0 ? `agy exited with ${exitCode}`
              : !replyMarkdown ? "Antigravity returned an empty reply. Inspect the session before retrying." : undefined;
            return { ok: !error, replyMarkdown, sessionId: parsed.conversation_id, error };
          }
        } catch {
          // Fall back to raw text.
        }
        return {
          ok: exitCode === 0 && trimmed.length > 0,
          replyMarkdown: trimmed,
          error: exitCode !== 0 ? stderr.trim() || `agy exited with ${exitCode}` : !trimmed ? "Antigravity returned an empty reply." : undefined,
        };
      },
    };
  },
};
