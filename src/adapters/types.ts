import type { Osc7501Record } from "../rex/osc.js";
import type { RexBlockModes, RexBlockProcess, RexResumeRecord } from "../rex/client.js";
import type { PaneSessionRegistration } from "../rex/state.js";

export type SubagentPolicy = "allow" | "encourage" | "forbid";
export type PermissionProfile = "read-only" | "default" | "dangerous";

export interface DangerousModeCapability {
  supported: boolean;
  enforced: boolean;
  interactiveFlags: readonly string[];
  headlessFlags: readonly string[];
  summary: string;
  envOverrideVar: string;
}

export interface HarnessCapabilities {
  interactiveTui: boolean;
  headlessExec: boolean;
  structuredTranscript: "jsonl" | "tree_jsonl" | "dual_jsonl" | "shared_markdown" | "none";
  screenWhenNoStatus?: boolean;
  /** Its screen leaves out HTML comments, so an end marker in one is never seen. */
  hidesHtmlComments?: boolean;
  osc7501Support: "native" | "extension" | "none";
  sameCwdDisambiguation: "exact" | "heuristic" | "none";
  enforcesReadOnlyFlags: boolean;
  enforcesSubagentFlags: boolean;
  writeDirectory?: boolean;
  effortLevels?: readonly string[];
  dangerousMode?: DangerousModeCapability;
  subagents: {
    supported: boolean;
    callerDelegationHint: string;
    calleeEncourageHint: string;
    calleeForbidHint: string;
  };
}

export interface BlockInspectionSnapshot {
  blockId: string;
  hostId?: string;
  windowLabel?: string;
  title: string;
  process: RexBlockProcess;
  statusRecords: Osc7501Record[];
  resumeRecords: RexResumeRecord[];
  registration?: PaneSessionRegistration | null;
  env?: NodeJS.ProcessEnv;
  isRemoteHost?: boolean;
}

export interface DetectedHarness {
  adapterId: string;
  harnessPid: number;
  isForegroundItself: boolean;
  foregroundChildName?: string;
  sessionUuid?: string;
  /** The conversation is the one the harness's own note for this program names, not the one it was started with. */
  sessionNoted?: boolean;
  isRemoteSsh?: boolean;
}

export interface ResolvedBinary {
  executable: string;
  prefixArgs: string[];
  source: "env_override" | "sibling_node" | "path" | "standard_location";
}

export interface TranscriptRef {
  adapterId: string;
  status: "ready" | "pending_first_turn" | "unavailable";
  confidence: "exact" | "inferred" | "none";
  evidence: string;
  sessionId?: string;
  path?: string;
  secondaryPath?: string;
}

export interface NormalizedTurn {
  index: number;
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
  isFinalAnswer?: boolean;
}

export interface TranscriptReadResult {
  cursor: Record<string, unknown>;
  turns: NormalizedTurn[];
  isIdle: boolean;
  hasPendingSubagents: boolean;
  matchedRequestTurnSeen?: boolean;
  matchedReplyFinalized?: boolean;
  matchedReplyMarkdown?: string;
  matchedReplyError?: string;
}

export interface ScreenClassification {
  state: "ready" | "working" | "dialog_blocked" | "shell" | "unknown";
  hasUnsentDraft: boolean;
  reason?: string;
}

export interface InteractiveLaunchOptions {
  cwd: string;
  sessionUuid?: string;
  /**
   * Start as a copy of this conversation: everything said so far, under a new conversation id. The conversation
   * it was copied from is never written to.
   */
  forkOf?: string;
  model?: string;
  effort?: string;
  writeDir?: string;
  permissionProfile: PermissionProfile;
  subagentPolicy: SubagentPolicy;
  /**
   * Tools the peer may not use, in the harness's own words for them, on top of what the permissions take away.
   * Only Claude Code has such a list. `account move` passes on what the pane it copies was started without.
   */
  disallowedTools?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface InteractiveLaunchPlan {
  command: string[];
  sessionUuid?: string;
  readOnlyEnforced: boolean;
  subagentPolicyEnforced: boolean;
  dangerousModeApplied?: boolean;
  dangerousFlagsUsed?: readonly string[];
}

export interface HeadlessExecOptions {
  cwd: string;
  prompt: string;
  sessionUuid?: string;
  model?: string;
  effort?: string;
  writeDir?: string;
  permissionProfile: PermissionProfile;
  subagentPolicy: SubagentPolicy;
  env?: NodeJS.ProcessEnv;
}

export interface HeadlessExecPlan {
  executable: string;
  args: string[];
  stdinPrompt?: string;
  cwd: string;
  readOnlyEnforced: boolean;
  subagentPolicyEnforced: boolean;
  dangerousModeApplied?: boolean;
  dangerousFlagsUsed?: readonly string[];
  parseOutput(stdout: string, stderr: string, exitCode: number): {
    ok: boolean;
    replyMarkdown: string;
    sessionId?: string;
    error?: string;
  };
}

export interface ComposerSnapshot {
  text: string;
  outside: string;
  piScroll?: string;
  /** Claude Code's top rule when rows of the draft stand above its box: "─── ↑ 5 more ───". */
  claudeScroll?: string;
}

export interface HarnessAdapter {
  /** Parse the current editor only. Core still verifies the complete paste twice. */
  readComposer?(screen: string): ComposerSnapshot;
  /** False while the editor is only partly on the screen. */
  editorDrawn?(screen: string): boolean;
  readonly id: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly primaryBinaryName?: string;
  readonly testedVersions: string;
  readonly capabilities: HarnessCapabilities;

  defaultHeadlessDangerousFlags?(bin: ResolvedBinary, env?: NodeJS.ProcessEnv): readonly string[];
  detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null;
  resolveBinary(env?: NodeJS.ProcessEnv): ResolvedBinary | null;
  resolveTranscript(
    snapshot: BlockInspectionSnapshot,
    detected: DetectedHarness,
    opts?: {
      captureScreen?: () => string;
      env?: NodeJS.ProcessEnv;
      /** A request that was just sent to this pane. An adapter may look for the conversation that holds it. */
      request?: { id: string; sentAtMs: number; /** Look now, whenever the last look was. */ atOnce?: boolean };
    },
  ): TranscriptRef;
  readTranscript(
    ref: TranscriptRef,
    opts?: {
      sinceCursor?: Record<string, unknown> | null;
      requestId?: string;
      maxTurns?: number;
    },
  ): TranscriptReadResult;
  classifyScreen(screenText: string, modes?: RexBlockModes): ScreenClassification;
  buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan;
  buildHeadlessExec?(opts: HeadlessExecOptions): HeadlessExecPlan;
}

/**
 * Safe, zero-code declarative adapter manifest (`~/.config/rex-agents/adapters/*.json`)
 * so users can register custom internal CLIs without executing arbitrary code.
 */
export interface DeclarativeAdapterManifest {
  schemaVersion: 1;
  id: string;
  displayName: string;
  aliases?: string[];
  binaryNames: string[];
  envOverrideVar?: string;
  osc7501AppNames?: string[];
  /**
   * Optional explicit script path for interpreter-backed harnesses (e.g. Python/Node
   * wrappers where `interactiveArgs` also includes interpreter options). When omitted,
   * rex-agents infers the script path from `interactiveArgs`.
   */
  scriptPath?: string;
  /** Disable pane detection and launches for a command that can only run headless. */
  interactiveTui?: boolean;
  interactiveArgs?: string[];
  /** Literal single-line prompt, e.g. "acme>". Editor runs to the bottom of the screen. */
  promptPrefix?: string;
  modelFlag?: string;
  effortFlag?: string;
  effortLevels?: string[];
  readOnlyArgs?: string[];
  dangerousArgs?: string[];
  dangerousHeadlessArgs?: string[];
  dangerousModeSummary?: string;
  headless?: {
    /**
     * Arguments passed to the headless command. When `promptMode` is `"last_arg"`,
     * include `"{prompt}"` (or `...={prompt}`) to pin exact prompt placement;
     * otherwise the prompt is appended after `args` while keeping any trailing
     * option flag adjacent to its prompt value.
     */
    args: string[];
    promptMode: "last_arg" | "stdin";
    outputFormat: "text" | "json_field";
    jsonField?: string;
  };
  readyPromptRegex?: string;
  dialogBlockedRegex?: string;
  supportsSubagents?: boolean;
}
