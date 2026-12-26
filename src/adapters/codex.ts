import { CODEX_EMPTY, codexFooter, withoutDots } from "../core/paste.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CONTEXT_WRAPPER_RE =
  /^\s*<(environment_context|user_instructions|permissions_instructions|collaboration_mode|skills_instructions|apps_instructions|plugins_instructions|app-context|app_context|subagent_notification)\b[^>]*>[\s\S]*<\/\1>\s*$/;

function getCodexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
  return join(base, "sessions");
}

function isRootRolloutFile(filePath: string): { isRoot: boolean; threadId?: string; cwd?: string } {
  try {
    const firstNewline = readFileSync(filePath, "utf8").split(/\r?\n/, 1)[0] ?? "";
    if (!firstNewline) return { isRoot: true };
    const rec = JSON.parse(firstNewline) as {
      type?: string;
      payload?: {
        id?: string;
        cwd?: string;
        parent_thread_id?: string | null;
        source?: { subagent?: { thread_spawn?: { parent_thread_id?: string } } };
      };
    };
    if (rec.type === "session_meta" && rec.payload) {
      const parentId =
        rec.payload.parent_thread_id ?? rec.payload.source?.subagent?.thread_spawn?.parent_thread_id;
      return {
        isRoot: !parentId,
        threadId: rec.payload.id,
        cwd: rec.payload.cwd,
      };
    }
  } catch {
    // Ignore parse errors on partial write.
  }
  return { isRoot: true };
}

export function findRolloutByThreadId(threadId: string, env?: NodeJS.ProcessEnv): string | undefined {
  const root = getCodexSessionsDir(env);
  if (!existsSync(root)) return undefined;
  const years = readdirSync(root).sort().reverse();
  for (const y of years) {
    const yDir = join(root, y);
    if (!statSync(yDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const m of readdirSync(yDir).sort().reverse()) {
      const mDir = join(yDir, m);
      if (!statSync(mDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const d of readdirSync(mDir).sort().reverse()) {
        const dDir = join(mDir, d);
        if (!statSync(dDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const fn of readdirSync(dDir)) {
          if (fn.endsWith(`${threadId}.jsonl`) && fn.startsWith("rollout-")) {
            const candidate = join(dDir, fn);
            if (isRootRolloutFile(candidate).isRoot) return candidate;
          }
        }
      }
    }
  }
  return undefined;
}

const lastRequestScan = new Map<string, number>();

/**
 * The conversation that holds this request, where nothing else says which one a pane writes: on Linux Codex
 * hides its open files, takes no conversation id on its command line and prints none. The request's own id is
 * long and random, and only a file changed since it was sent is read. Two files that hold it name nothing.
 */
export function findRolloutByRequest(requestId: string, sinceMs: number, env?: NodeJS.ProcessEnv, now = Date.now(), atOnce = false): string | undefined {
  const root = getCodexSessionsDir(env);
  if (!requestId || !existsSync(root)) return undefined;
  // A long wait asks many times a second. The folder is walked at most once a second for one request, unless
  // the caller is about to settle for less and wants to know now.
  const last = lastRequestScan.get(requestId);
  if (!atOnce && last !== undefined && now - last < 1000) return undefined;
  if (lastRequestScan.size > 200) lastRequestScan.clear();
  lastRequestScan.set(requestId, now);
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        if (depth < 3) walk(full, depth + 1);
      } else if (name.startsWith("rollout-") && name.endsWith(".jsonl") && st.mtimeMs >= sinceMs - 2000) {
        if (!isRootRolloutFile(full).isRoot) continue;
        let text: string;
        try {
          text = readFileSync(full, "utf8");
        } catch {
          continue;
        }
        if (!text.includes(requestId)) continue;
        const holds = text.split(/\r?\n/).some((line) => {
          if (!line.includes(requestId)) return false;
          try {
            const rec = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; content?: unknown } };
            return rec.type === "response_item" && rec.payload?.type === "message" && rec.payload.role === "user" &&
              matchesPeerRequestTurn(extractCodexMessageText(rec.payload.content), requestId);
          } catch {
            return false;
          }
        });
        if (holds) found.push(full);
      }
    }
  };
  walk(root, 0);
  return found.length === 1 ? found[0] : undefined;
}

function extractResumeUuidFromCommand(cmd?: readonly string[]): string | undefined {
  if (!cmd) return undefined;
  for (let i = 0; i < cmd.length; i++) {
    const arg = cmd[i] ?? "";
    if (arg === "resume" && i + 1 < cmd.length && UUID_RE.test(cmd[i + 1] ?? "")) {
      return cmd[i + 1];
    }
  }
  return undefined;
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const blk = item as { type?: string; text?: string };
    if ((blk.type === "input_text" || blk.type === "output_text" || blk.type === "text") && blk.text) {
      const t = blk.text.trim();
      if (t && !CONTEXT_WRAPPER_RE.test(t)) {
        parts.push(t);
      }
    }
  }
  return parts.join("\n\n").trim();
}

function extractCodexErrorMessage(err: unknown): string | undefined {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return undefined;
}

export const codexAdapter: HarnessAdapter = {
  id: "codex",
  displayName: "Codex",
  aliases: ["openai-codex"],
  testedVersions: "0.177+",
  capabilities: {
    effortLevels: ["low", "medium", "high", "xhigh"],
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "jsonl",
    osc7501Support: "native",
    sameCwdDisambiguation: "exact",
    enforcesReadOnlyFlags: true,
    enforcesSubagentFlags: false,
    dangerousMode: {
      supported: true,
      enforced: true,
      interactiveFlags: ["--dangerously-bypass-approvals-and-sandbox"],
      headlessFlags: ["--dangerously-bypass-approvals-and-sandbox"],
      summary: "Skips all confirmation prompts and executes commands without sandboxing (`--dangerously-bypass-approvals-and-sandbox`).",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_CODEX",
    },
    subagents: {
      supported: true,
      callerDelegationHint:
        "Delegate slow `rex-agents ask` or `rex-agents fanout` consultations to a Codex subagent when parallel delegation is permitted, or use `--wait` / `rex-agents wait <request_id>`.",
      calleeEncourageHint:
        "If helpful, spawn read-only subagents to verify multiple angles in parallel and synthesize their findings before finishing your turn.",
      calleeForbidHint:
        "Do NOT spawn subagents; answer directly in this thread.",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    if (isSshForeground(snapshot.process)) {
      const st = evaluateProgramStatusTree(snapshot.statusRecords);
      if (st.effectiveApp === "codex") {
        return {
          adapterId: "codex",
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
        tokens.some((t) => t === "codex" || t.endsWith("/codex")) ||
        matchesActiveBinaryOverride(entry, snapshot, "codex", "CODEX_CLI_PATH"),
    );
    if (!hit) return null;

    const resumeRec = snapshot.resumeRecords.find(
      (r) => (!r.owner?.pid || r.owner.pid === hit.pid) && (r.program === "codex" || r.rule?.startsWith("codex")),
    );
    const sessionUuid =
      snapshot.registration?.harness === "codex"
        ? snapshot.registration.sessionId
        : extractResumeUuidFromCommand(resumeRec?.command);

    return {
      adapterId: "codex",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
      sessionUuid,
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["codex"],
      envOverrideVar: "CODEX_CLI_PATH",
      env,
    });
  },

  resolveTranscript(snapshot, detected, opts): TranscriptRef {
    if (detected.isRemoteSsh) {
      return {
        adapterId: "codex",
        status: "unavailable",
        confidence: "none",
        evidence: "remote_ssh_pane",
      };
    }

    // 1. Explicit registration from hook / coordinator.
    if (snapshot.registration?.harness === "codex" && snapshot.registration.transcriptPath) {
      return {
        adapterId: "codex",
        status: existsSync(snapshot.registration.transcriptPath) ? "ready" : "pending_first_turn",
        confidence: "exact",
        evidence: "session_registry",
        sessionId: snapshot.registration.sessionId,
        path: snapshot.registration.transcriptPath,
      };
    }

    // 2. Explicit resume UUID on argv.
    if (detected.sessionUuid) {
      const found = findRolloutByThreadId(detected.sessionUuid, opts?.env);
      if (found) {
        return {
          adapterId: "codex",
          status: "ready",
          confidence: "exact",
          evidence: "resume_argv_uuid",
          sessionId: detected.sessionUuid,
          path: found,
        };
      }
    }

    // 3. Open file descriptor on rollout-*.jsonl (excluding subagent child rollouts!).
    const openFiles = listOpenFilesForProcessTree(detected.harnessPid).filter(
      (f) => f.includes("/sessions/") && /rollout-.*\.jsonl$/.test(f),
    );
    const rootOpen = openFiles.filter((f) => isRootRolloutFile(f).isRoot);
    if (rootOpen.length === 1 && rootOpen[0]) {
      const meta = isRootRolloutFile(rootOpen[0]);
      return {
        adapterId: "codex",
        status: "ready",
        confidence: "exact",
        evidence: "open_fd_rollout",
        sessionId: meta.threadId,
        path: rootOpen[0],
      };
    }

    // 4. Verified Codex TUI footer UUIDv7 (Codex prints its exact thread UUID in the TUI status footer).
    if (opts?.captureScreen) {
      try {
        // A copy says which conversation it was forked from. That id is the other one's, never its own.
        const footer = opts.captureScreen().split(/\r?\n/).slice(-12).filter((line) => !/forked from/i.test(line)).join("\n");
        const m = footer.match(/\b(01[0-9a-f]{6}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
        if (m?.[1]) {
          const threadId = m[1];
          const found = findRolloutByThreadId(threadId, opts.env);
          return {
            adapterId: "codex",
            status: found ? "ready" : "pending_first_turn",
            confidence: "exact",
            evidence: "tui_footer_thread_uuid",
            sessionId: threadId,
            path: found,
          };
        }
      } catch {
        // Ignore capture failure during passive discovery.
      }
    }

    // 5. The one conversation that holds the request just sent to this pane. It is a finding, not a proof,
    // until whoever asked reads the request back out of it.
    if (opts?.request) {
      const held = findRolloutByRequest(opts.request.id, opts.request.sentAtMs, opts.env, Date.now(), opts.request.atOnce === true);
      if (held) {
        return {
          adapterId: "codex",
          status: "ready",
          confidence: "inferred",
          evidence: "request_in_rollout",
          sessionId: isRootRolloutFile(held).threadId,
          path: held,
        };
      }
    }

    return {
      adapterId: "codex",
      status: "pending_first_turn",
      confidence: "none",
      evidence: "unmapped_fresh_or_closed_fd",
    };
  },

  readTranscript(ref, opts): TranscriptReadResult {
    let resolvedPath = ref.path;
    if (!resolvedPath && ref.sessionId) {
      resolvedPath = findRolloutByThreadId(ref.sessionId);
    }
    if (!resolvedPath || !existsSync(resolvedPath)) {
      return {
        cursor: { lineCount: 0, byteSize: 0 },
        turns: [],
        isIdle: true,
        hasPendingSubagents: false,
        matchedRequestTurnSeen: false,
      };
    }

    const raw = readFileSync(resolvedPath, "utf8");
    const st = statSync(resolvedPath);
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const prevLineCount = Number(opts?.sinceCursor?.lineCount ?? 0);

    const turns: NormalizedTurn[] = [];
    let turnIdx = 0;
    let isIdle = true;
    let matchedRequestTurnSeen = false;
    let collectingForRequest = false;
    let latestAssistantAfterRequest: string | undefined;
    let taskCompletedAfterRequest = false;
    let matchedReplyError: string | undefined;
    let pendingTurnError: string | undefined;

    lines.forEach((line, idx) => {
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const rtype = rec.type;
      const payload = (rec.payload && typeof rec.payload === "object" ? rec.payload : {}) as Record<
        string,
        unknown
      >;

      if (rtype === "response_item" && payload.type === "message") {
        const role = payload.role;
        const text = extractCodexMessageText(payload.content);
        if (!text) return;

        if (role === "user") {
          isIdle = false;
          turns.push({
            index: turnIdx++,
            role: "user",
            text,
            timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
          });
          if (opts?.requestId && idx >= prevLineCount && matchesPeerRequestTurn(text, opts.requestId)) {
            matchedRequestTurnSeen = true;
            collectingForRequest = true;
            latestAssistantAfterRequest = undefined;
            taskCompletedAfterRequest = false;
            matchedReplyError = undefined;
            pendingTurnError = undefined;
          } else if (collectingForRequest) {
            if (!taskCompletedAfterRequest && pendingTurnError) {
              matchedReplyError = pendingTurnError;
            }
            collectingForRequest = false;
          }
        } else if (role === "assistant") {
          const isFinal = payload.phase === "final_answer" || payload.phase === undefined;
          turns.push({
            index: turnIdx++,
            role: "assistant",
            text,
            timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined,
            isFinalAnswer: isFinal,
          });
          if (collectingForRequest && isFinal) {
            latestAssistantAfterRequest = text;
          }
        }
      } else if (rtype === "event_msg" && payload.type === "task_complete") {
        isIdle = true;
        if (collectingForRequest) {
          const taskErr = extractCodexErrorMessage(payload.error);
          if (taskErr) {
            matchedReplyError = taskErr;
          } else {
            if (
              !latestAssistantAfterRequest &&
              typeof payload.last_agent_message === "string" &&
              payload.last_agent_message.trim()
            ) {
              latestAssistantAfterRequest = payload.last_agent_message.trim();
            }
            if (latestAssistantAfterRequest) {
              taskCompletedAfterRequest = true;
              pendingTurnError = undefined;
            } else if (pendingTurnError) {
              matchedReplyError = pendingTurnError;
            } else {
              taskCompletedAfterRequest = true;
            }
          }
          collectingForRequest = false;
        }
      } else if (rtype === "event_msg" && (payload.type === "error" || payload.type === "turn_aborted")) {
        const evErr =
          extractCodexErrorMessage(payload.error) ??
          extractCodexErrorMessage(payload.message) ??
          extractCodexErrorMessage(payload.reason);
        if (payload.type === "error") {
          if (collectingForRequest && evErr) {
            pendingTurnError = evErr;
          }
        } else {
          isIdle = true;
          if (collectingForRequest) {
            matchedReplyError = evErr ?? pendingTurnError ?? "turn aborted";
            collectingForRequest = false;
          }
        }
      } else if (rtype === "event_msg" && payload.type === "task_started") {
        isIdle = false;
      }
    });

    const maxTurns = opts?.maxTurns ?? 20;
    const matchedReplyFinalized =
      matchedRequestTurnSeen && taskCompletedAfterRequest && Boolean(latestAssistantAfterRequest);
    return {
      cursor: { lineCount: lines.length, byteSize: st.size, path: resolvedPath },
      turns: turns.length > maxTurns ? turns.slice(-maxTurns) : turns,
      isIdle,
      hasPendingSubagents: false,
      matchedRequestTurnSeen,
      matchedReplyFinalized,
      matchedReplyMarkdown: matchedReplyFinalized ? latestAssistantAfterRequest : undefined,
      matchedReplyError: matchedReplyFinalized ? undefined : matchedReplyError,
    };
  },

  classifyScreen(screenText: string): ScreenClassification {
    const tail = screenTail(screenText, 20);
    if (/Fetching downloads for: codex|Downloading\s+\d/i.test(tail)) {
      return { state: "working", hasUnsentDraft: false, reason: "self_updating" };
    }
    if (
      /(?:^|\n)\s*(?:›\s*)?1\.\s*Update now\b|enter continue\s*·\s*esc skip|Update available[\s\S]*?(?:1\.\s*Update now|Skip until next version|enter continue)/i.test(
        tail,
      )
    ) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "update_modal" };
    }
    if (/Allow command|Approve|Do you trust|Press enter to confirm/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "approval_dialog" };
    }
    if (/• Working\s*\(|esc to interrupt/i.test(tail)) {
      return { state: "working", hasUnsentDraft: false };
    }
    // Codex 0.180 moves dots (braille characters) through the spaces around its empty editor, also right after the prompt.
    const rows = tail.split(/\r?\n/).reverse();
    const promptLine = rows.find((ln) => /^\s*›(?:\s|$)/.test(withoutDots(ln)) && !/^\s*›\s*\d+\.\s+/.test(ln));
    if (promptLine !== undefined) {
      const after = promptLine.replace(/^\s*›\s*/, "").trim();
      const isPlaceholder = CODEX_EMPTY.test(withoutDots(promptLine)) || /^Ask Codex to do anything/i.test(after);
      return {
        state: "ready",
        // A recalled image stands above an editor that looks empty, and would be sent too.
        hasUnsentDraft: (after.length > 0 && !isPlaceholder) ||
          /^\s+(?:\[Image #\d+\]\s*)+$/.test(rows.slice(rows.indexOf(promptLine) + 1).find((ln) => withoutDots(ln).trim()) ?? ""),
      };
    }
    return { state: "unknown", hasUnsentDraft: false };
  },

  editorDrawn(screenText: string): boolean {
    return /^─{5,}$/m.test(screenText) || codexFooter(screenText).length > 0;
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Codex (`codex`) binary not found");
    const args: string[] = [
      ...bin.prefixArgs,
      "-c",
      "check_for_update_on_startup=false",
      "-C",
      opts.cwd,
    ];
    if (opts.effort) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
    if (opts.model) args.push("-m", opts.model);
    let readOnlyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("-s", "read-only");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "codex",
        defaultFlags: this.capabilities.dangerousMode?.interactiveFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    // `codex fork ID` takes the same options as a plain start, after the word and before the id.
    if (opts.forkOf) {
      args.splice(bin.prefixArgs.length, 0, "fork");
      args.push(opts.forkOf);
    }
    return {
      command: [bin.executable, ...args],
      readOnlyEnforced,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
    };
  },

  buildHeadlessExec(opts: HeadlessExecOptions): HeadlessExecPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Codex (`codex`) binary not found");
    const args: string[] = [
      ...bin.prefixArgs,
      "-c",
      "check_for_update_on_startup=false",
      "exec",
      "--json",
      "-C",
      opts.cwd,
    ];
    if (opts.effort) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
    if (opts.model) args.push("-m", opts.model);
    let readOnlyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    if (opts.permissionProfile === "read-only") {
      args.push("--sandbox", "read-only");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "codex",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    args.push("-");

    return {
      executable: bin.executable,
      args,
      stdinPrompt: opts.prompt,
      cwd: opts.cwd,
      readOnlyEnforced,
      subagentPolicyEnforced: false,
      dangerousModeApplied,
      dangerousFlagsUsed,
      parseOutput(stdout, stderr, exitCode) {
        let lastAgentMessage = "";
        let threadId: string | undefined;
        let errorMsg: string | undefined;
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as {
              type?: string;
              thread_id?: string;
              message?: string;
              item?: { type?: string; text?: string };
            };
            if (ev.thread_id) threadId = ev.thread_id;
            if (ev.type === "item.completed" && ev.item?.type === "agent_message" && ev.item.text) {
              lastAgentMessage = ev.item.text;
            } else if (ev.type === "error" && ev.message) {
              errorMsg = ev.message;
            }
          } catch {
            // Non-JSON line.
          }
        }
        const reply = lastAgentMessage || stdout.trim();
        return {
          ok: exitCode === 0 && !errorMsg && reply.length > 0,
          replyMarkdown: reply,
          sessionId: threadId,
          error: errorMsg ?? (exitCode !== 0 ? stderr.trim() || `codex exec exited with ${exitCode}` : undefined),
        };
      },
    };
  },
};
