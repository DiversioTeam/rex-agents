import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type PrivilegePosture = "bypass" | "read-only" | "standard" | "unknown";

export interface RepoScopeIdentity {
  canonicalCwd: string;
  gitWorktreeRoot: string | null;
  gitCommonDir: string | null;
}

const repoCache = new Map<string, RepoScopeIdentity>();

export function safeRealpath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Resolve canonical directory, git worktree root, and git common dir (shared across
 * sibling worktrees of the same repository) without mutating anything.
 */
export function resolveRepoScope(cwd: string | undefined | null): RepoScopeIdentity {
  const canonicalCwd = safeRealpath(cwd || process.cwd());
  const cached = repoCache.get(canonicalCwd);
  if (cached) return cached;

  let gitWorktreeRoot: string | null = null;
  let gitCommonDir: string | null = null;
  try {
    const out = execFileSync(
      "git",
      ["-C", canonicalCwd, "rev-parse", "--show-toplevel", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 },
    )
      .trim()
      .split(/\r?\n/);
    if (out[0]) {
      gitWorktreeRoot = safeRealpath(out[0].trim());
    }
    if (out[1]) {
      gitCommonDir = safeRealpath(resolve(canonicalCwd, out[1].trim()));
    }
  } catch {
    // Not inside a git repository.
  }

  const identity: RepoScopeIdentity = { canonicalCwd, gitWorktreeRoot, gitCommonDir };
  repoCache.set(canonicalCwd, identity);
  return identity;
}

export interface ScopeCheckOptions {
  allowCrossRepo?: boolean;
  allowSiblingWorktrees?: boolean;
}

/**
 * Default policy: allow targets inside the exact same git worktree root (or same
 * canonical cwd when outside git), plus sibling worktrees sharing `.git/commondir`
 * when `allowSiblingWorktrees` is enabled (default true for discovery/peek, opt-in for ask).
 */
export function isWithinRepoScope(
  caller: RepoScopeIdentity,
  target: RepoScopeIdentity,
  opts: ScopeCheckOptions = {},
): boolean {
  if (opts.allowCrossRepo) return true;
  if (caller.gitWorktreeRoot || target.gitWorktreeRoot) {
    if (!caller.gitWorktreeRoot || !target.gitWorktreeRoot) return false;
    if (caller.gitWorktreeRoot === target.gitWorktreeRoot) return true;
    if (
      opts.allowSiblingWorktrees &&
      caller.gitCommonDir &&
      target.gitCommonDir &&
      caller.gitCommonDir === target.gitCommonDir
    ) {
      return true;
    }
    return false;
  }
  return (
    target.canonicalCwd === caller.canonicalCwd ||
    target.canonicalCwd.startsWith(`${caller.canonicalCwd}/`) ||
    caller.canonicalCwd.startsWith(`${target.canonicalCwd}/`)
  );
}

const BYPASS_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yes-always",
  "--yolo",
]);

const READONLY_FLAGS = new Set(["--restricted"]);

/**
 * Inspect a resume command array ONLY for known permission posture flags.
 * Never returns raw flag values or environment variables so embedded secrets cannot leak.
 */
export function detectPrivilegePosture(
  command?: readonly string[] | null,
  extraHints?: { sandboxPolicy?: string; approvalMode?: string },
): PrivilegePosture {
  if (extraHints?.sandboxPolicy === "danger-full-access") return "bypass";
  if (extraHints?.sandboxPolicy === "read-only") return "read-only";

  if (!command || command.length === 0) return "unknown";
  for (let i = 1; i < command.length; i++) {
    const arg = command[i] ?? "";
    if (BYPASS_FLAGS.has(arg)) return "bypass";
    if (READONLY_FLAGS.has(arg)) return "read-only";
    if ((arg === "--permission-mode" || arg === "--mode" || arg === "-s" || arg === "--sandbox") && i + 1 < command.length) {
      const val = command[i + 1] ?? "";
      if (val === "bypassPermissions" || val === "danger-full-access") return "bypass";
      if (val === "plan" || val === "read-only") return "read-only";
    }
    if (arg.startsWith("--permission-mode=plan") || arg.startsWith("--mode=plan") || arg.startsWith("--sandbox=read-only")) {
      return "read-only";
    }
    if (arg.startsWith("--permission-mode=bypassPermissions") || arg.startsWith("--sandbox=danger-full-access")) {
      return "bypass";
    }
  }
  return "standard";
}
