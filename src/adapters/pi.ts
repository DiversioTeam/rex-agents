import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  compareSemverDesc,
  isSshForeground,
  listOpenFilesForProcessTree,
  matchesActiveBinaryOverride,
  matchesPeerRequestTurn,
  matchProcessInHierarchy,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
  piEditorFrame,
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

function outputArgs(bin: { executable: string; prefixArgs: string[] }, root: string, env?: NodeJS.ProcessEnv): string[] {
  const file = fileURLToPath(new URL("../pi-extension/output.js", import.meta.url));
  const isolation = ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--extension", file];
  // Probe the selected local binary with extension discovery disabled. An older
  // build that cannot load our tool must never fall back to unrestricted Pi.
  const probe = spawnSync(bin.executable, [...bin.prefixArgs, ...isolation, "--help"], {
    env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  });
  const flags = new Set(probe.stdout?.split(/[\s,=]+/));
  if (probe.status !== 0 || !["--no-mcp","--no-extensions","--rex-output-scope","--tools","--exclude-tools"]
    .every((flag) => flags.has(flag))) {
    throw new Error("--write-dir requires local Pi with extension isolation, tool filtering and --no-mcp.");
  }
  const st = lstatSync(root, { bigint: true });
  if (!st.isDirectory()) throw new Error("--write-dir no longer identifies a directory.");
  const scope = JSON.stringify({ root, dev: String(st.dev), ino: String(st.ino) });
  return [...isolation, "--rex-output-scope", scope, "--tools", "read,ls,grep,find,write_output"];
}

const SKILL_TAG_RE = /^<skill\s+name="[^"]+"[\s\S]*?<\/skill>\s*/m;

function discoverPiStandalones(): string[] {
  const shareDir = join(homedir(), ".local", "share");
  if (!existsSync(shareDir)) return [];
  try {
    return readdirSync(shareDir)
      .filter((d) => /^pi-\d+\.\d+\.\d+/.test(d))
      .sort(compareSemverDesc)
      .map((d) => join(shareDir, d, "node_modules", ".bin", "pi"));
  } catch {
    return [];
  }
}

function getPiSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) return env.PI_CODING_AGENT_SESSION_DIR.trim();
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  return join(agentDir, "sessions");
}

function findPiSessionFileById(sessionId: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (sessionId.startsWith("/") && existsSync(sessionId)) return sessionId;
  const root = getPiSessionsRoot(env);
  if (!existsSync(root)) return undefined;
  try {
    for (const sub of readdirSync(root)) {
      const subDir = join(root, sub);
      if (!statSync(subDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const fn of readdirSync(subDir)) {
        if (fn.endsWith(".jsonl") && fn.includes(sessionId)) {
          return join(subDir, fn);
        }
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return undefined;
}

function extractPiSessionArg(cmd?: readonly string[]): string | undefined {
  if (!cmd) return undefined;
  for (let i = 0; i < cmd.length; i++) {
    const arg = cmd[i] ?? "";
    if ((arg === "--session" || arg === "--session-id") && i + 1 < cmd.length) {
      return cmd[i + 1];
    }
    const eq = arg.match(/^--(?:session|session-id)=(.+)$/);
    if (eq?.[1]) return eq[1];
  }
  return undefined;
}

function extractPiText(content: unknown): string {
  if (typeof content === "string") return content.replace(SKILL_TAG_RE, "").trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const blk = b as { type?: string; text?: string };
    if (blk.type === "text" && typeof blk.text === "string") {
      const cleaned = blk.text.replace(SKILL_TAG_RE, "").trim();
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n\n").trim();
}

export const piAdapter: HarnessAdapter = {
  id: "pi",
  displayName: "Pi",
  aliases: ["pi-coding-agent", "earendil-pi"],
  testedVersions: "1.7.0 - 1.10.x",
  capabilities: {
    writeDirectory: true,
    effortLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    interactiveTui: true,
    headlessExec: true,
    structuredTranscript: "tree_jsonl",
    osc7501Support: "native",
    sameCwdDisambiguation: "exact",
    enforcesReadOnlyFlags: true,
    enforcesSubagentFlags: true,
    dangerousMode: {
      supported: true,
      enforced: true,
      interactiveFlags: ["--approve"],
      headlessFlags: ["--approve"],
      summary: "Trusts project-local files for the run (`--approve`); Pi's built-in tools already execute without per-call prompts.",
      envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_PI",
    },
    subagents: {
      supported: true,
      callerDelegationHint:
        "If `pi-subagents` is installed, use the `subagent` tool to run `rex-agents ask` or `rex-agents fanout` in an isolated child session; otherwise use `rex-agents ask --wait 120s`.",
      calleeEncourageHint:
        "If `pi-subagents` (`subagent` tool) is available, feel free to fan out read-only subagents and synthesize their results before finishing.",
      calleeForbidHint:
        "Do NOT invoke the `subagent` tool during this request.",
    },
  },

  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
    if (isSshForeground(snapshot.process)) {
      const st = evaluateProgramStatusTree(snapshot.statusRecords);
      if (st.effectiveApp === "pi") {
        return {
          adapterId: "pi",
          harnessPid: snapshot.process.foreground?.pid ?? 0,
          isForegroundItself: true,
          isRemoteSsh: true,
        };
      }
      return null;
    }

    let hit = matchProcessInHierarchy(
      snapshot.process,
      (tokens, entry) =>
        tokens.some(
          (t) =>
            t === "pi" ||
            t.endsWith("/pi") ||
            t.includes("pi-coding-agent") ||
            /\/pi-\d+\.\d+\.\d+\//.test(t),
        ) || matchesActiveBinaryOverride(entry, snapshot, "pi", "PI_CLI_PATH"),
    );

    // On macOS, pnpm/npm `#!/bin/sh` wrapper shims for `pi` can appear in Rex's process table
    // with `{ name: "bash", argv0: "/bin/sh" }` while Pi is running, while Rex's owner-bound
    // OSC 7501 status and resume records confirm `program: "pi"`. Route through
    // `matchProcessInHierarchy` so nested multiplexers (`tmux`/`zellij`/`screen`) stay rejected
    // and ancestor matching still works while Pi runs a foreground tool subprocess.
    if (!hit) {
      hit = matchProcessInHierarchy(snapshot.process, (_tokens, entry) => {
        if (!entry.pid) return false;
        const st = evaluateProgramStatusTree(snapshot.statusRecords, entry.pid);
        const ownerOscMatch = st.effectiveApp === "pi" && st.rootOwnerPid === entry.pid;
        const ownerResume = snapshot.resumeRecords.some(
          (r) =>
            r.owner?.pid === entry.pid &&
            (r.program === "pi" || r.rule === "pi" || r.rule?.startsWith("pi-")),
        );
        return ownerOscMatch || ownerResume;
      });
    }
    if (!hit) return null;

    const resumeRec = snapshot.resumeRecords.find(
      (r) => (!r.owner?.pid || r.owner.pid === hit.pid) && (r.program === "pi" || r.rule?.startsWith("pi")),
    );
    const sessionUuid =
      snapshot.registration?.harness === "pi"
        ? snapshot.registration.sessionId
        : extractPiSessionArg(resumeRec?.command);

    return {
      adapterId: "pi",
      harnessPid: hit.pid,
      isForegroundItself: hit.isForegroundItself,
      foregroundChildName: hit.foregroundChildName,
      sessionUuid,
    };
  },

  resolveBinary(env?: NodeJS.ProcessEnv) {
    return resolveHarnessBinary({
      binaryNames: ["pi"],
      envOverrideVar: "PI_CLI_PATH",
      extraCandidates: discoverPiStandalones(),
      env,
    });
  },

  resolveTranscript(snapshot, detected, opts): TranscriptRef {
    if (detected.isRemoteSsh) {
      return {
        adapterId: "pi",
        status: "unavailable",
        confidence: "none",
        evidence: "remote_ssh_pane",
      };
    }

    if (snapshot.registration?.harness === "pi") {
      const p =
        snapshot.registration.transcriptPath ??
        findPiSessionFileById(snapshot.registration.sessionId, opts?.env);
      return {
        adapterId: "pi",
        status: p && existsSync(p) ? "ready" : "pending_first_turn",
        confidence: "exact",
        evidence: "pi_extension_registry",
        sessionId: snapshot.registration.sessionId,
        path: p,
      };
    }

    if (detected.sessionUuid) {
      const found = findPiSessionFileById(detected.sessionUuid, opts?.env);
      return {
        adapterId: "pi",
        status: found ? "ready" : "pending_first_turn",
        confidence: "exact",
        evidence: "osc7577_resume_uuid",
        sessionId: detected.sessionUuid,
        path: found,
      };
    }

    const openFiles = listOpenFilesForProcessTree(detected.harnessPid).filter(
      (f) => f.includes("/sessions/") && f.endsWith(".jsonl"),
    );
    if (openFiles.length === 1 && openFiles[0]) {
      return {
        adapterId: "pi",
        status: "ready",
        confidence: "exact",
        evidence: "open_fd_session",
        path: openFiles[0],
      };
    }

    return {
      adapterId: "pi",
      status: "pending_first_turn",
      confidence: "none",
      evidence: "unmapped_pi_session",
    };
  },

  readTranscript(ref, opts): TranscriptReadResult {
    let resolvedPath = ref.path;
    if (!resolvedPath && ref.sessionId) {
      resolvedPath = findPiSessionFileById(ref.sessionId);
    }
    if (!resolvedPath || !existsSync(resolvedPath)) {
      return {
        cursor: { entryCount: 0, leafId: null },
        turns: [],
        isIdle: true,
        hasPendingSubagents: false,
        matchedRequestTurnSeen: false,
      };
    }

    const raw = readFileSync(resolvedPath, "utf8");
    const st = statSync(resolvedPath);
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const prevEntryCount = Number(opts?.sinceCursor?.entryCount ?? 0);

    interface PiEntry {
      lineIdx: number;
      id?: string;
      parentId?: string | null;
      type?: string;
      timestamp?: string;
      message?: {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
        content?: unknown;
      };
    }

    const entries: PiEntry[] = [];
    const byId = new Map<string, PiEntry>();
    let newestWithId: PiEntry | null = null;

    lines.forEach((line, lineIdx) => {
      try {
        const parsed = JSON.parse(line) as Omit<PiEntry, "lineIdx">;
        if (parsed.type === "session") return;
        const entry: PiEntry = { ...parsed, lineIdx };
        entries.push(entry);
        if (entry.id) {
          byId.set(entry.id, entry);
          newestWithId = entry;
        }
      } catch {
        // Ignore partial line.
      }
    });

    // Reconstruct the active branch path from newest leaf back to root via parentId!
    let activeBranch: PiEntry[] = entries;
    if (newestWithId) {
      const chain: PiEntry[] = [];
      const visited = new Set<string>();
      let cur: PiEntry | undefined = newestWithId;
      while (cur && cur.id && !visited.has(cur.id)) {
        visited.add(cur.id);
        chain.push(cur);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      activeBranch = chain.reverse();
    }

    const turns: NormalizedTurn[] = [];
    let turnIdx = 0;
    let isIdle = true;
    let matchedRequestTurnSeen = false;
    let collectingForRequest = false;
    let latestFinalReply: string | undefined;
    let requestFinalized = false;
    let requestFailureReason: string | undefined;

    for (const entry of activeBranch) {
      if (entry.type !== "message" || !entry.message) continue;
      const role = entry.message.role;
      if (role === "user") {
        const text = extractPiText(entry.message.content);
        if (!text) continue;
        isIdle = false;
        turns.push({
          index: turnIdx++,
          role: "user",
          text,
          timestamp: entry.timestamp,
        });
        if (opts?.requestId && entry.lineIdx >= prevEntryCount && matchesPeerRequestTurn(text, opts.requestId)) {
          matchedRequestTurnSeen = true;
          collectingForRequest = true;
          latestFinalReply = undefined;
          requestFinalized = false;
          requestFailureReason = undefined;
        } else if (collectingForRequest) {
          collectingForRequest = false;
        }
      } else if (role === "assistant") {
        const stopReason = entry.message.stopReason;
        const isSuccessfulFinish =
          stopReason === undefined || stopReason === "stop" || stopReason === "end_turn";
        isIdle = stopReason !== "toolUse";
        const text = extractPiText(entry.message.content);
        if (text) {
          turns.push({
            index: turnIdx++,
            role: "assistant",
            text,
            timestamp: entry.timestamp,
            isFinalAnswer: isSuccessfulFinish,
          });
          if (collectingForRequest) {
            if (isSuccessfulFinish) {
              latestFinalReply = text;
              requestFinalized = true;
              requestFailureReason = undefined;
            } else if (stopReason === "toolUse") {
              latestFinalReply = undefined;
              requestFinalized = false;
              requestFailureReason = undefined;
            } else {
              latestFinalReply = undefined;
              requestFinalized = false;
              const detail =
                typeof entry.message.errorMessage === "string" ? entry.message.errorMessage.trim() : "";
              requestFailureReason = detail
                ? `Pi ended turn without completing (stopReason="${stopReason}"): ${detail}`
                : `Pi ended turn without completing (stopReason="${stopReason}")`;
            }
          }
        } else if (collectingForRequest && !isSuccessfulFinish) {
          latestFinalReply = undefined;
          requestFinalized = false;
          const detail =
            typeof entry.message.errorMessage === "string" ? entry.message.errorMessage.trim() : "";
          requestFailureReason =
            stopReason === "toolUse"
              ? undefined
              : detail
                ? `Pi ended turn without completing (stopReason="${stopReason}"): ${detail}`
                : `Pi ended turn without completing (stopReason="${stopReason}")`;
        }
      } else if (role === "toolResult") {
        isIdle = false;
        if (collectingForRequest) {
          requestFinalized = false;
          requestFailureReason = undefined;
        }
      }
    }

    const maxTurns = opts?.maxTurns ?? 20;
    const matchedReplyFinalized =
      matchedRequestTurnSeen && requestFinalized && Boolean(latestFinalReply);
    return {
      cursor: {
        entryCount: lines.length,
        byteSize: st.size,
        leafId: (newestWithId as PiEntry | null)?.id ?? null,
      },
      turns: turns.length > maxTurns ? turns.slice(-maxTurns) : turns,
      isIdle,
      hasPendingSubagents: false,
      matchedRequestTurnSeen,
      matchedReplyFinalized,
      matchedReplyMarkdown: matchedReplyFinalized ? latestFinalReply : undefined,
      matchedReplyError: matchedRequestTurnSeen && !matchedReplyFinalized ? requestFailureReason : undefined,
    };
  },

  classifyScreen(screenText: string): ScreenClassification {
    const lines = screenText.split(/\r?\n/);
    const frame = piEditorFrame(lines);
    const tail = screenTail(screenText, 18, frame?.top);
    if (/Approve tool|Allow command|\[y\/n\]/i.test(tail)) {
      return { state: "dialog_blocked", hasUnsentDraft: false, reason: "approval_prompt" };
    }
    if (/Thinking|Working|esc to cancel|esc to interrupt/i.test(tail)) {
      return { state: "working", hasUnsentDraft: false };
    }
    if (frame) {
      const draft = frame.hiddenBelow || frame.piScroll || lines.slice(frame.top + 1, frame.bottom).join("").trim();
      return { state: "ready", hasUnsentDraft: Boolean(draft) };
    }
    return { state: "unknown", hasUnsentDraft: false };
  },

  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
    const bin = this.resolveBinary(opts.env);
    if (!bin) throw new Error("Pi (`pi`) binary not found");
    const sessionUuid = opts.sessionUuid ?? randomUUID();
    const args: string[] = [...bin.prefixArgs, "--session-id", sessionUuid];
    if (opts.effort) args.push("--thinking", opts.effort);
    if (opts.model) args.push("--model", opts.model);

    let readOnlyEnforced = false;
    let subagentPolicyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    const excluded: string[] = [];

    if (opts.writeDir) {
      args.push(...outputArgs(bin, opts.writeDir, opts.env));
      excluded.push("bash", "edit", "write", "subagent");
      subagentPolicyEnforced = true;
    } else if (opts.permissionProfile === "read-only") {
      args.push("--tools", "read,grep,find,ls");
      excluded.push("edit", "write", "bash");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "pi",
        defaultFlags: this.capabilities.dangerousMode?.interactiveFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    if (opts.subagentPolicy === "forbid" && !subagentPolicyEnforced) {
      excluded.push("subagent");
      subagentPolicyEnforced = true;
    }
    if (excluded.length > 0) {
      args.push("--exclude-tools", excluded.join(","));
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
    if (!bin) throw new Error("Pi (`pi`) binary not found");
    const args: string[] = [...bin.prefixArgs, "-p", "--no-session"];
    if (opts.effort) args.push("--thinking", opts.effort);
    if (opts.model) args.push("--model", opts.model);

    let readOnlyEnforced = false;
    let subagentPolicyEnforced = false;
    let dangerousModeApplied = false;
    let dangerousFlagsUsed: string[] = [];
    const excluded: string[] = [];

    if (opts.writeDir) {
      args.push(...outputArgs(bin, opts.writeDir, opts.env));
      excluded.push("bash", "edit", "write", "subagent");
      subagentPolicyEnforced = true;
    } else if (opts.permissionProfile === "read-only") {
      args.push("--tools", "read,grep,find,ls");
      excluded.push("edit", "write", "bash");
      readOnlyEnforced = true;
    } else if (opts.permissionProfile === "dangerous") {
      const resolved = resolveDangerousModeFlags({
        adapterId: "pi",
        defaultFlags: this.capabilities.dangerousMode?.headlessFlags ?? [],
        env: opts.env,
      });
      args.push(...resolved.flags);
      dangerousFlagsUsed = resolved.flags;
      dangerousModeApplied = resolved.flags.length > 0;
    }
    if (opts.subagentPolicy === "forbid" && !subagentPolicyEnforced) {
      excluded.push("subagent");
      subagentPolicyEnforced = true;
    }
    if (excluded.length > 0) {
      args.push("--exclude-tools", excluded.join(","));
    }
    args.push("--", opts.prompt);

    return {
      executable: bin.executable,
      args,
      cwd: opts.cwd,
      readOnlyEnforced,
      subagentPolicyEnforced,
      dangerousModeApplied,
      dangerousFlagsUsed,
      parseOutput(stdout, stderr, exitCode) {
        const reply = stdout.trim();
        return {
          ok: exitCode === 0 && reply.length > 0,
          replyMarkdown: reply,
          error: exitCode !== 0 ? stderr.trim() || `pi exited with ${exitCode}` : undefined,
        };
      },
    };
  },
};
