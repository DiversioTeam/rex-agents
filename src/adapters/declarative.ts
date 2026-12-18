import { basename, posix } from "node:path";
import { evaluateProgramStatusTree } from "../rex/osc.js";
import {
  extractEntryExactPaths,
  getDangerousArgsEnvVar,
  getRemoteBinaryEnvVar,
  isGenericInterpreterName,
  isSshForeground,
  matchesActiveBinaryOverride,
  matchProcessInHierarchy,
  resolveDangerousModeFlags,
  resolveHarnessBinary,
} from "./helpers.js";
import type {
  BlockInspectionSnapshot,
  DeclarativeAdapterManifest,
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

type InterpreterFamily = "python" | "shell" | "js" | "ruby" | "perl" | "php" | "lua" | "java" | "uv" | "other";

interface InterpreterArgGrammar {
  stopShort: string;
  valueShort: string;
  stopLong: ReadonlySet<string>;
  valueLong: ReadonlySet<string>;
}

const INTERPRETER_GRAMMARS: Record<InterpreterFamily, InterpreterArgGrammar> = {
  python: {
    stopShort: "cm",
    valueShort: "WX",
    stopLong: new Set(),
    valueLong: new Set(["--check-hash-based-pycs"]),
  },
  shell: {
    stopShort: "cs",
    valueShort: "oO",
    stopLong: new Set(),
    valueLong: new Set(["--rcfile", "--init-file"]),
  },
  js: {
    stopShort: "ep",
    valueShort: "rC",
    stopLong: new Set(["--eval", "--print"]),
    valueLong: new Set([
      "--require",
      "--import",
      "--loader",
      "--experimental-loader",
      "--conditions",
      "--env-file",
      "--env-file-if-exists",
      "--preload",
      "--config",
    ]),
  },
  ruby: {
    stopShort: "e",
    valueShort: "Ir",
    stopLong: new Set(),
    valueLong: new Set(),
  },
  perl: {
    stopShort: "eE",
    valueShort: "I",
    stopLong: new Set(),
    valueLong: new Set(),
  },
  php: {
    stopShort: "rBREF",
    valueShort: "dc",
    stopLong: new Set(),
    valueLong: new Set(),
  },
  lua: {
    stopShort: "e",
    valueShort: "l",
    stopLong: new Set(),
    valueLong: new Set(),
  },
  java: {
    stopShort: "",
    valueShort: "",
    stopLong: new Set(),
    valueLong: new Set(["-cp", "-classpath", "--class-path", "--module-path", "--add-opens", "--add-exports"]),
  },
  uv: {
    stopShort: "",
    valueShort: "",
    stopLong: new Set(),
    valueLong: new Set(["--directory", "--project", "--python", "--with"]),
  },
  other: {
    stopShort: "",
    valueShort: "",
    stopLong: new Set(),
    valueLong: new Set(),
  },
};

function getInterpreterFamily(rawBase: string): InterpreterFamily {
  const lower = rawBase.toLowerCase().replace(/\.exe$/, "");
  if (/^(?:pythonw?|pypy)\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "python";
  if (/^(?:sh|bash|zsh|fish|dash|ash|ksh|csh|tcsh)\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "shell";
  if (/^(?:node(?:js)?\d*(?:\.\d+)*[a-z]?|bun|deno|tsx|npx)$/.test(lower)) return "js";
  if (/^ruby\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "ruby";
  if (/^perl\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "perl";
  if (/^php\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "php";
  if (/^lua(?:jit)?\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "lua";
  if (/^java\d*(?:\.\d+)*[a-z]?$/.test(lower)) return "java";
  if (lower === "uv" || lower === "uvx") return "uv";
  return "other";
}

function extractConfiguredScript(
  manifest: DeclarativeAdapterManifest,
  interpreterFamily: InterpreterFamily,
): string | null {
  const explicit = manifest.scriptPath?.trim();
  if (explicit) return explicit;
  const args = manifest.interactiveArgs;
  if (!args) return null;
  const grammar = INTERPRETER_GRAMMARS[interpreterFamily];
  let afterDoubleDash = false;
  let skipNext = false;
  for (const raw of args) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!afterDoubleDash) {
      if (trimmed === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (interpreterFamily === "shell" && trimmed.startsWith("+") && trimmed.length > 1) {
        const cluster = trimmed.slice(1);
        for (let i = 0; i < cluster.length; i++) {
          const ch = cluster[i]!;
          if (grammar.valueShort.includes(ch)) {
            if (i === cluster.length - 1) skipNext = true;
            break;
          }
        }
        continue;
      }
      if (trimmed.startsWith("-") && trimmed.length > 1) {
        const flagName = trimmed.includes("=") ? trimmed.slice(0, trimmed.indexOf("=")) : trimmed;
        if (grammar.stopLong.has(flagName)) {
          return null;
        }
        if (grammar.valueLong.has(flagName)) {
          if (!trimmed.includes("=")) skipNext = true;
          continue;
        }
        if (!trimmed.startsWith("--")) {
          const cluster = trimmed.slice(1);
          for (let i = 0; i < cluster.length; i++) {
            const ch = cluster[i]!;
            if (grammar.stopShort.includes(ch)) {
              return null;
            }
            if (grammar.valueShort.includes(ch)) {
              if (i === cluster.length - 1) skipNext = true;
              break;
            }
          }
        }
        continue;
      }
    }
    // Preserve the first script operand after recognized interpreter options so a
    // script's own arguments (e.g. `python3 runner templates/format.py`) are never
    // mistaken for the worker script. Use `manifest.scriptPath` for custom option grammars.
    return trimmed;
  }
  return null;
}

function matchesConfiguredScript(configuredScript: string, entryScript: string, paneCwd: string): boolean {
  const configuredIsAbs = configuredScript.startsWith("/");
  const entryIsAbs = entryScript.startsWith("/");
  const normalizedConfigured = posix.normalize(configuredScript);
  const normalizedEntry = posix.normalize(entryScript);
  const normalizedCwd = paneCwd.trim();

  if (configuredIsAbs && entryIsAbs) {
    return normalizedEntry === normalizedConfigured;
  }
  if (!configuredIsAbs && entryIsAbs) {
    if (!normalizedCwd.startsWith("/")) return false;
    return normalizedEntry === posix.resolve(normalizedCwd, configuredScript);
  }
  if (configuredIsAbs && !entryIsAbs) {
    if (!normalizedCwd.startsWith("/")) return false;
    return posix.resolve(normalizedCwd, entryScript) === normalizedConfigured;
  }
  return normalizedEntry === normalizedConfigured;
}

/**
 * Compile a pure JSON `DeclarativeAdapterManifest` into a full `HarnessAdapter`
 * without executing any untrusted JavaScript code.
 */
export function createDeclarativeAdapter(manifest: DeclarativeAdapterManifest): HarnessAdapter {
  if (manifest.schemaVersion !== 1 || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(manifest.id)) {
    throw new Error(`Invalid declarative adapter manifest id/version: ${JSON.stringify(manifest.id)}`);
  }
  if (
    !Array.isArray(manifest.binaryNames) ||
    manifest.binaryNames.length === 0 ||
    !manifest.binaryNames.every((b) => typeof b === "string" && b.trim().length > 0)
  ) {
    throw new Error(`Declarative adapter "${manifest.id}" must declare at least one non-empty string binaryName`);
  }
  if (
    manifest.scriptPath !== undefined &&
    (typeof manifest.scriptPath !== "string" || manifest.scriptPath.trim().length === 0)
  ) {
    throw new Error(`Declarative adapter "${manifest.id}" scriptPath must be a non-empty string when provided`);
  }
  if (
    manifest.interactiveArgs !== undefined &&
    (!Array.isArray(manifest.interactiveArgs) || !manifest.interactiveArgs.every((a) => typeof a === "string"))
  ) {
    throw new Error(`Declarative adapter "${manifest.id}" interactiveArgs must be an array of strings when provided`);
  }

  const readyRe = manifest.readyPromptRegex ? new RegExp(manifest.readyPromptRegex, "m") : null;
  const blockedRe = manifest.dialogBlockedRegex ? new RegExp(manifest.dialogBlockedRegex, "im") : null;
  const oscApps = new Set(manifest.osc7501AppNames ?? []);
  const bareDedicatedBinSet = new Set<string>();
  const absDedicatedBins: Array<{ exactPath: string; base: string }> = [];
  const interpreterBins: Array<{ exactPath?: string; base: string }> = [];
  for (const b of manifest.binaryNames) {
    const trimmed = b.trim();
    if (!trimmed) continue;
    const base = basename(trimmed);
    if (isGenericInterpreterName(base)) {
      interpreterBins.push({
        exactPath: trimmed.startsWith("/") ? posix.normalize(trimmed) : undefined,
        base,
      });
    } else if (trimmed.startsWith("/")) {
      absDedicatedBins.push({
        exactPath: posix.normalize(trimmed),
        base,
      });
    } else {
      const lower = trimmed.toLowerCase();
      bareDedicatedBinSet.add(lower);
    }
  }
  const remoteBinEnvVar = getRemoteBinaryEnvVar(manifest.id);
  const defaultDangerousInteractive = manifest.dangerousArgs ?? [];
  const defaultDangerousHeadless = manifest.dangerousHeadlessArgs ?? manifest.dangerousArgs ?? [];
  const dangerousEnvVar = getDangerousArgsEnvVar(manifest.id);

  const adapter: HarnessAdapter = {
    id: manifest.id,
    displayName: manifest.displayName || manifest.id,
    aliases: manifest.aliases ?? [],
    primaryBinaryName: manifest.binaryNames[0],
    testedVersions: "declarative-v1",
    capabilities: {
      interactiveTui: true,
      headlessExec: Boolean(manifest.headless),
      structuredTranscript: "none",
      osc7501Support: oscApps.size > 0 ? "native" : "none",
      sameCwdDisambiguation: "none",
      enforcesReadOnlyFlags: Boolean(manifest.readOnlyArgs && manifest.readOnlyArgs.length > 0),
      enforcesSubagentFlags: false,
      dangerousMode: {
        supported: true,
        enforced: defaultDangerousInteractive.length > 0 || defaultDangerousHeadless.length > 0,
        interactiveFlags: defaultDangerousInteractive,
        headlessFlags: defaultDangerousHeadless,
        summary:
          manifest.dangerousModeSummary ??
          (defaultDangerousInteractive.length > 0
            ? `Passes manifest dangerousArgs (${defaultDangerousInteractive.join(" ")}); overridable via ${dangerousEnvVar}.`
            : `No default dangerousArgs in manifest; configure dangerousArgs in JSON or ${dangerousEnvVar}.`),
        envOverrideVar: dangerousEnvVar,
      },
      subagents: {
        supported: Boolean(manifest.supportsSubagents),
        callerDelegationHint: "Delegate slow `rex-agents` queries to a worker/subagent when supported.",
        calleeEncourageHint: manifest.supportsSubagents
          ? "Feel free to use internal subagents and synthesize their output before finishing."
          : "",
        calleeForbidHint: manifest.supportsSubagents ? "Do NOT spawn subagents for this request." : "",
      },
    },

    detectProcess(snapshot: BlockInspectionSnapshot): DetectedHarness | null {
      if (isSshForeground(snapshot.process)) {
        const st = evaluateProgramStatusTree(snapshot.statusRecords);
        if (st.effectiveApp && oscApps.has(st.effectiveApp)) {
          return {
            adapterId: manifest.id,
            harnessPid: snapshot.process.foreground?.pid ?? 0,
            isForegroundItself: true,
            isRemoteSsh: true,
          };
        }
        return null;
      }

      const env = snapshot.env ?? process.env;
      const activeOverrideRaw = snapshot.isRemoteHost
        ? env[remoteBinEnvVar]?.trim()
        : manifest.envOverrideVar
          ? env[manifest.envOverrideVar]?.trim()
          : undefined;

      let effectiveInterpreterBins = interpreterBins;
      if (activeOverrideRaw) {
        const overrideBase = basename(activeOverrideRaw);
        if (isGenericInterpreterName(overrideBase)) {
          effectiveInterpreterBins = [
            ...interpreterBins,
            {
              exactPath: activeOverrideRaw.startsWith("/") ? posix.normalize(activeOverrideRaw) : undefined,
              base: overrideBase,
            },
          ];
        }
      }

      const hit = matchProcessInHierarchy(snapshot.process, (tokens, entry) => {
        if (matchesActiveBinaryOverride(entry, snapshot, manifest.id, manifest.envOverrideVar)) {
          return true;
        }
        if (absDedicatedBins.length > 0) {
          const entryPaths = extractEntryExactPaths(entry);
          if (entryPaths.length > 0) {
            if (absDedicatedBins.some((ab) => entryPaths.includes(ab.exactPath))) {
              return true;
            }
          } else {
            const entryName = basename((entry.argv0 || entry.name || "").replace(/^-/, ""));
            if (absDedicatedBins.some((ab) => entryName === ab.base)) {
              return true;
            }
          }
        }
        const lowerTokens = tokens.map((t) => t.toLowerCase());
        if (
          bareDedicatedBinSet.size > 0 &&
          lowerTokens.some(
            (t) => bareDedicatedBinSet.has(t) || [...bareDedicatedBinSet].some((b) => t.endsWith(`/${b}`)),
          )
        ) {
          return true;
        }
        if (effectiveInterpreterBins.length === 0) return false;

        // Interpreter-backed adapters (e.g. python3/python3.12/node running a configured script) MUST NOT
        // match arbitrary unrelated interpreter processes; require case-sensitive script identity,
        // OSC app match, or explicit same-PID pane registration alongside the interpreter binary.
        const argv0Clean = entry.argv0?.trim().replace(/^-/, "") ?? "";
        const entryPathRaw = (
          entry.invoked_path ||
          entry.path ||
          (argv0Clean.includes("/") ? argv0Clean : "")
        ).trim();
        const entryPathNorm = entryPathRaw ? posix.normalize(entryPathRaw) : "";
        const entryBase = basename(entryPathRaw || entry.name || "");
        const matchedInterpreter = effectiveInterpreterBins.find((ib) =>
          ib.exactPath
            ? entryPathNorm
              ? entryPathNorm === ib.exactPath
              : entryBase === ib.base
            : entryBase === ib.base,
        );
        if (!matchedInterpreter) return false;

        const configuredScript = extractConfiguredScript(
          manifest,
          getInterpreterFamily(matchedInterpreter.base),
        );
        const entryScript = entry.script?.trim();
        if (configuredScript && entryScript) {
          const paneCwd =
            entry.cwd?.trim() ||
            (entry.pid === snapshot.process.foreground?.pid ? snapshot.process.foreground?.cwd?.trim() : "") ||
            "";
          return matchesConfiguredScript(configuredScript, entryScript, paneCwd);
        }
        const st = evaluateProgramStatusTree(snapshot.statusRecords, entry.pid);
        if (st.effectiveApp && oscApps.has(st.effectiveApp) && st.rootOwnerPid === entry.pid) {
          return true;
        }
        if (snapshot.registration?.harness === manifest.id && snapshot.registration.pid === entry.pid) {
          return true;
        }
        return false;
      });
      if (!hit) return null;
      return {
        adapterId: manifest.id,
        harnessPid: hit.pid,
        isForegroundItself: hit.isForegroundItself,
        foregroundChildName: hit.foregroundChildName,
      };
    },

    resolveBinary(env?: NodeJS.ProcessEnv) {
      return resolveHarnessBinary({
        binaryNames: manifest.binaryNames,
        envOverrideVar: manifest.envOverrideVar,
        env,
      });
    },

    resolveTranscript(): TranscriptRef {
      return {
        adapterId: manifest.id,
        status: "unavailable",
        confidence: "none",
        evidence: "declarative_adapter_uses_reply_file_contract",
      };
    },

    readTranscript(): TranscriptReadResult {
      return { cursor: {}, turns: [], isIdle: true, hasPendingSubagents: false };
    },

    classifyScreen(screenText: string): ScreenClassification {
      const tail = screenText.split(/\r?\n/).slice(-15).join("\n");
      if (blockedRe && blockedRe.test(tail)) {
        return { state: "dialog_blocked", hasUnsentDraft: false };
      }
      if (readyRe && readyRe.test(tail)) {
        return { state: "ready", hasUnsentDraft: false };
      }
      return { state: tail.trim() ? "ready" : "unknown", hasUnsentDraft: false };
    },

    buildInteractiveLaunch(opts: InteractiveLaunchOptions): InteractiveLaunchPlan {
      const bin = this.resolveBinary(opts.env);
      if (!bin) throw new Error(`${manifest.displayName} binary not found`);
      const interactiveArgs = manifest.interactiveArgs ?? [];
      const extraProfileArgs: string[] = [];
      let readOnlyEnforced = false;
      let dangerousModeApplied = false;
      let dangerousFlagsUsed: string[] = [];
      if (opts.permissionProfile === "read-only" && manifest.readOnlyArgs?.length) {
        extraProfileArgs.push(...manifest.readOnlyArgs);
        readOnlyEnforced = true;
      } else if (opts.permissionProfile === "dangerous") {
        const resolved = resolveDangerousModeFlags({
          adapterId: manifest.id,
          defaultFlags: defaultDangerousInteractive,
          env: opts.env,
        });
        extraProfileArgs.push(...resolved.flags);
        dangerousFlagsUsed = resolved.flags;
        dangerousModeApplied = resolved.flags.length > 0;
      }
      const doubleDashIdx = interactiveArgs.indexOf("--");
      const args =
        doubleDashIdx !== -1
          ? [
              ...bin.prefixArgs,
              ...interactiveArgs.slice(0, doubleDashIdx),
              ...extraProfileArgs,
              ...interactiveArgs.slice(doubleDashIdx),
            ]
          : [...bin.prefixArgs, ...interactiveArgs, ...extraProfileArgs];
      return {
        command: [bin.executable, ...args],
        readOnlyEnforced,
        subagentPolicyEnforced: false,
        dangerousModeApplied,
        dangerousFlagsUsed,
      };
    },
  };

  if (manifest.headless) {
    const hSpec = manifest.headless;
    const OPTION_FLAG_RE = /^-{1,2}[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
    adapter.buildHeadlessExec = (opts: HeadlessExecOptions): HeadlessExecPlan => {
      const bin = adapter.resolveBinary(opts.env);
      if (!bin) throw new Error(`${manifest.displayName} binary not found`);
      const extraProfileArgs: string[] = [];
      let readOnlyEnforced = false;
      let dangerousModeApplied = false;
      let dangerousFlagsUsed: string[] = [];
      if (opts.permissionProfile === "read-only" && manifest.readOnlyArgs?.length) {
        extraProfileArgs.push(...manifest.readOnlyArgs);
        readOnlyEnforced = true;
      } else if (opts.permissionProfile === "dangerous") {
        const resolved = resolveDangerousModeFlags({
          adapterId: manifest.id,
          defaultFlags: defaultDangerousHeadless,
          env: opts.env,
        });
        extraProfileArgs.push(...resolved.flags);
        dangerousFlagsUsed = resolved.flags;
        dangerousModeApplied = resolved.flags.length > 0;
      }

      const deliveredPrompt =
        opts.permissionProfile === "read-only" && !readOnlyEnforced
          ? `READ-ONLY REQUEST: Inspect and answer only. Do NOT edit, stage, commit, delete repository files, or run mutating commands.\n\n${opts.prompt}`
          : opts.prompt;

      const args: string[] = [...bin.prefixArgs];
      const doubleDashIdx = hSpec.args.indexOf("--");
      const placeholderIdx = hSpec.args.findIndex((token) => token.includes("{prompt}"));

      if (hSpec.promptMode === "stdin") {
        if (doubleDashIdx !== -1) {
          args.push(
            ...hSpec.args.slice(0, doubleDashIdx),
            ...extraProfileArgs,
            ...hSpec.args.slice(doubleDashIdx),
          );
        } else {
          args.push(...hSpec.args, ...extraProfileArgs);
        }
      } else if (placeholderIdx !== -1) {
        // Insert profile flags before any `--` end-of-options delimiter, or right before the
        // prompt argument (and its paired option flag such as `--text {prompt}`), keeping
        // option/value pairs and `--` operand boundaries intact.
        let insertBeforeIdx =
          !(hSpec.args[placeholderIdx] ?? "").startsWith("-") &&
          placeholderIdx > 0 &&
          OPTION_FLAG_RE.test(hSpec.args[placeholderIdx - 1] ?? "")
            ? placeholderIdx - 1
            : placeholderIdx;
        if (doubleDashIdx !== -1 && doubleDashIdx < insertBeforeIdx) {
          insertBeforeIdx = doubleDashIdx;
        }
        const substituted = hSpec.args.map((token) =>
          token.replaceAll("{prompt}", () => deliveredPrompt),
        );
        args.push(
          ...substituted.slice(0, insertBeforeIdx),
          ...extraProfileArgs,
          ...substituted.slice(insertBeforeIdx),
        );
      } else {
        // Legacy `promptMode: "last_arg"` without `{prompt}`: place profile flags before any
        // `--` end-of-options delimiter or trailing option flag expecting the prompt value.
        const lastToken = hSpec.args[hSpec.args.length - 1] ?? "";
        const trailingValueFlag = hSpec.args.length > 0 && OPTION_FLAG_RE.test(lastToken);
        const insertBeforeIdx =
          doubleDashIdx !== -1
            ? doubleDashIdx
            : trailingValueFlag
              ? hSpec.args.length - 1
              : hSpec.args.length;
        args.push(
          ...hSpec.args.slice(0, insertBeforeIdx),
          ...extraProfileArgs,
          ...hSpec.args.slice(insertBeforeIdx),
          deliveredPrompt,
        );
      }

      return {
        executable: bin.executable,
        args,
        stdinPrompt: hSpec.promptMode === "stdin" ? deliveredPrompt : undefined,
        cwd: opts.cwd,
        readOnlyEnforced,
        subagentPolicyEnforced: false,
        dangerousModeApplied,
        dangerousFlagsUsed,
        parseOutput(stdout, stderr, exitCode) {
          const trimmed = stdout.trim();
          if (hSpec.outputFormat === "json_field" && hSpec.jsonField) {
            try {
              const obj = JSON.parse(trimmed) as Record<string, unknown>;
              const val = obj[hSpec.jsonField];
              if (typeof val === "string") {
                return { ok: exitCode === 0, replyMarkdown: val };
              }
            } catch {
              // Fall back to text.
            }
          }
          return {
            ok: exitCode === 0 && trimmed.length > 0,
            replyMarkdown: trimmed,
            error: exitCode !== 0 ? stderr.trim() || `${manifest.id} exited with ${exitCode}` : undefined,
          };
        },
      };
    };
  }

  return adapter;
}
