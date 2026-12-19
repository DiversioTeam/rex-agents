import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterRegistry } from "../adapters/registry.js";
import { CliRexClient, resolveRexBinary } from "../rex/client.js";
import { getStateRoot } from "../rex/state.js";

const MARKER_FILE = ".rex-agents-managed.json";

export interface SkillTargetStatus {
  name: string;
  harnesses: string[];
  targetDir: string;
  status: "installed" | "missing" | "foreign_or_symlink" | "provided_by_marketplace";
  detail?: string;
}

export interface SetupReport {
  packageSkillSourceDir: string;
  targets: SkillTargetStatus[];
  piExtensionStatus: {
    piFound: boolean;
    status: "already_in_marketplace" | "already_configured" | "not_configured" | "pi_not_installed";
    hint?: string;
  };
}

export function resolvePackageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // `dist/src/core` -> `../../..` or `src/core` -> `../..`
  const candidates = [resolve(here, "..", "..", ".."), resolve(here, "..", "..")];
  for (const c of candidates) {
    if (existsSync(join(c, "package.json")) && existsSync(join(c, "skills", "rex-agents", "SKILL.md"))) {
      return c;
    }
  }
  throw new Error(`Unable to locate @diversio/rex-agents package root from ${here}`);
}

function getGlobalSkillTargets(env: NodeJS.ProcessEnv = process.env): Array<{
  name: string;
  harnesses: string[];
  dir: string;
}> {
  const home = homedir();
  const claudeBase = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const agentsSkillsDir = join(home, ".agents", "skills", "rex-agents");
  const claudeSkillsDir = join(claudeBase, "skills", "rex-agents");

  const targets: Array<{ name: string; harnesses: string[]; dir: string }> = [
    {
      name: "Universal Agent Skills (~/.agents/skills)",
      harnesses: ["codex", "pi", "agy", "opencode"],
      dir: agentsSkillsDir,
    },
    {
      name: "Claude Code Skills (~/.claude/skills)",
      harnesses: ["claude"],
      dir: claudeSkillsDir,
    },
  ];

  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome && resolve(codexHome) !== join(home, ".codex")) {
    targets.push({
      name: "Custom CODEX_HOME Skills",
      harnesses: ["codex"],
      dir: join(codexHome, "skills", "rex-agents"),
    });
  }

  return targets;
}

function checkClaudeMarketplaceHasRexAgents(env: NodeJS.ProcessEnv = process.env): boolean {
  const home = homedir();
  const claudeBase = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const pluginsDir = join(claudeBase, "plugins");
  if (!existsSync(pluginsDir)) return false;
  try {
    const settingsPath = join(claudeBase, "settings.json");
    if (existsSync(settingsPath)) {
      const txt = readFileSync(settingsPath, "utf8");
      if (txt.includes("rex-agents@")) return true;
    }
  } catch {
    // Ignore.
  }
  return false;
}

function inspectPiSettings(
  registry: AdapterRegistry,
  env: NodeJS.ProcessEnv = process.env,
): SetupReport["piExtensionStatus"] {
  const piAdapter = registry.get("pi");
  const piBin = piAdapter?.resolveBinary(env);
  if (!piBin) {
    return { piFound: false, status: "pi_not_installed" };
  }

  const piAgentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  const settingsPath = join(piAgentDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        packages?: string[];
      };
      const pkgs = settings.packages ?? [];
      if (pkgs.some((p) => p.includes("rex-agents"))) {
        return { piFound: true, status: "already_configured" };
      }
      if (pkgs.some((p) => p.includes("agent-skills-marketplace"))) {
        const mpRexPkg = join(
          piAgentDir,
          "git",
          "github.com",
          "DiversioTeam",
          "agent-skills-marketplace",
          "pi-packages",
          "rex-agents",
        );
        if (existsSync(mpRexPkg)) {
          return {
            piFound: true,
            status: "already_in_marketplace",
            hint: "Provided via DiversioTeam/agent-skills-marketplace",
          };
        }
      }
    } catch {
      // Ignore parse failures.
    }
  }

  return {
    piFound: true,
    status: "not_configured",
    hint: "Pi >=1.7 already emits native OSC 7501/7577; optionally run `pi install npm:@diversio/rex-agents` (or update agent-skills-marketplace) for instant session-file registration.",
  };
}

export function inspectSetupStatus(
  registry: AdapterRegistry,
  env: NodeJS.ProcessEnv = process.env,
): SetupReport {
  const pkgRoot = resolvePackageRoot();
  const sourceSkillDir = join(pkgRoot, "skills", "rex-agents");
  const claudeHasMp = checkClaudeMarketplaceHasRexAgents(env);

  const targets: SkillTargetStatus[] = getGlobalSkillTargets(env).map((t) => {
    if (t.harnesses.includes("claude") && claudeHasMp && !existsSync(t.dir)) {
      return {
        name: t.name,
        harnesses: t.harnesses,
        targetDir: t.dir,
        status: "provided_by_marketplace",
        detail: "Installed via Claude Code marketplace plugin",
      };
    }
    if (!existsSync(t.dir)) {
      return { name: t.name, harnesses: t.harnesses, targetDir: t.dir, status: "missing" };
    }
    try {
      const lst = lstatSync(t.dir);
      if (lst.isSymbolicLink()) {
        return {
          name: t.name,
          harnesses: t.harnesses,
          targetDir: t.dir,
          status: "foreign_or_symlink",
          detail: "Target is a symlink (left untouched)",
        };
      }
      if (existsSync(join(t.dir, MARKER_FILE)) && existsSync(join(t.dir, "SKILL.md"))) {
        return { name: t.name, harnesses: t.harnesses, targetDir: t.dir, status: "installed" };
      }
      return {
        name: t.name,
        harnesses: t.harnesses,
        targetDir: t.dir,
        status: "foreign_or_symlink",
        detail: "Directory exists without rex-agents managed marker",
      };
    } catch {
      return { name: t.name, harnesses: t.harnesses, targetDir: t.dir, status: "missing" };
    }
  });

  return {
    packageSkillSourceDir: sourceSkillDir,
    targets,
    piExtensionStatus: inspectPiSettings(registry, env),
  };
}

export function runSetup(
  registry: AdapterRegistry,
  opts: { dryRun?: boolean; force?: boolean; cliLauncherHint?: string; env?: NodeJS.ProcessEnv } = {},
): SetupReport & { actions: string[] } {
  const env = opts.env ?? process.env;
  const pkgRoot = resolvePackageRoot();
  const sourceSkillDir = join(pkgRoot, "skills", "rex-agents");
  const actions: string[] = [];
  const before = inspectSetupStatus(registry, env);

  for (const target of before.targets) {
    if (target.status === "provided_by_marketplace") {
      actions.push(`skip ${target.targetDir} (already provided by Claude marketplace plugin)`);
      continue;
    }
    if (target.status === "foreign_or_symlink" && !opts.force) {
      actions.push(`skip ${target.targetDir} (${target.detail ?? "not managed by rex-agents"}; pass --force to replace)`);
      continue;
    }
    if (opts.dryRun) {
      actions.push(`would install ${sourceSkillDir} -> ${target.targetDir}`);
      continue;
    }

    mkdirSync(dirname(target.targetDir), { recursive: true });
    if (existsSync(target.targetDir)) {
      rmSync(target.targetDir, { recursive: true, force: true });
    }
    cpSync(sourceSkillDir, target.targetDir, { recursive: true });

    // Record managed marker + resolved CLI entrypoint so agents can locate `rex-agents` even on minimal PATHs!
    const cliEntry = opts.cliLauncherHint || join(pkgRoot, "dist", "src", "cli.js");
    writeFileSync(
      join(target.targetDir, MARKER_FILE),
      `${JSON.stringify(
        {
          managedBy: "@diversio/rex-agents",
          installedAt: new Date().toISOString(),
          packageRoot: pkgRoot,
          cliEntry,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    actions.push(`installed ${target.targetDir}`);
  }

  const after = opts.dryRun ? before : inspectSetupStatus(registry, env);
  return { ...after, actions };
}

export function runRemove(
  registry: AdapterRegistry,
  opts: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
): { removed: string[]; skipped: string[] } {
  const env = opts.env ?? process.env;
  const status = inspectSetupStatus(registry, env);
  const removed: string[] = [];
  const skipped: string[] = [];

  for (const t of status.targets) {
    if (t.status === "installed") {
      if (!opts.dryRun) {
        rmSync(t.targetDir, { recursive: true, force: true });
      }
      removed.push(t.targetDir);
    } else if (t.status === "foreign_or_symlink") {
      skipped.push(`${t.targetDir} (${t.detail ?? "unmanaged"})`);
    }
  }
  return { removed, skipped };
}

export interface DoctorReport {
  ok: boolean;
  rex: {
    found: boolean;
    binaryPath?: string;
    serverConnected: boolean;
    deliverySupported: boolean;
    rexVersion?: string;
    apiRevision?: number;
    currentBlockId?: string | null;
    rexBaseSkillInstalled?: boolean;
    error?: string;
  };
  stateDir: {
    path: string;
    modeOctal: string;
  };
  harnesses: Array<{
    id: string;
    displayName: string;
    installed: boolean;
    executable?: string;
    source?: string;
    osc7501Support: string;
    structuredTranscript: string;
    headlessExec: boolean;
    subagentsSupported: boolean;
  }>;
  setup: SetupReport;
  warnings: string[];
}

export function runDoctor(
  registry: AdapterRegistry,
  env: NodeJS.ProcessEnv = process.env,
  server?: string,
): DoctorReport {
  const warnings: string[] = [...registry.warnings];
  let rexInfo: DoctorReport["rex"] = {
    found: false,
    serverConnected: false,
    deliverySupported: false,
  };

  try {
    const bin = resolveRexBinary(env);
    rexInfo.found = true;
    rexInfo.binaryPath = bin;
    const client = new CliRexClient({ binaryPath: bin, env, server });
    const who = client.whoami();
    rexInfo.serverConnected = true;
    rexInfo.rexVersion = who.rex_version;
    rexInfo.apiRevision = who.api_revision;
    rexInfo.currentBlockId = (client.server ? undefined : env.REX_BLOCK?.trim()) || who.block_id || null;
    try {
      client.checkDeliverySupport();
      rexInfo.deliverySupported = true;
    } catch (err) {
      rexInfo.error = `Pane delivery requires Rex block.event paste via stdin and send-key. ${(err as Error).message}`;
    }

    const sk = spawnSync(bin, ["skill", "status"], { encoding: "utf8", timeout: 4000 });
    rexInfo.rexBaseSkillInstalled = sk.status === 0 && /current/i.test(sk.stdout || "");
    if (!rexInfo.rexBaseSkillInstalled) {
      warnings.push("Base Rex agent skill is not fully installed; run `rex skill setup` alongside `rex-agents setup`.");
    }
  } catch (err: unknown) {
    rexInfo.error = (err as Error).message;
  }

  const statePath = getStateRoot(env);
  const st = statSync(statePath);
  const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");

  const harnesses = registry.list().map((ad) => {
    const bin = ad.resolveBinary(env);
    return {
      id: ad.id,
      displayName: ad.displayName,
      installed: Boolean(bin),
      executable: bin ? [bin.executable, ...bin.prefixArgs].join(" ") : undefined,
      source: bin?.source,
      osc7501Support: ad.capabilities.osc7501Support,
      structuredTranscript: ad.capabilities.structuredTranscript,
      headlessExec: ad.capabilities.headlessExec,
      subagentsSupported: ad.capabilities.subagents.supported,
    };
  });

  const setup = inspectSetupStatus(registry, env);
  if (setup.targets.some((t) => t.status === "missing")) {
    warnings.push("One or more global skill directories are missing `rex-agents`; run `rex-agents setup`.");
  }

  return {
    ok: rexInfo.found && rexInfo.serverConnected && rexInfo.deliverySupported,
    rex: rexInfo,
    stateDir: { path: statePath, modeOctal },
    harnesses,
    setup,
    warnings,
  };
}
