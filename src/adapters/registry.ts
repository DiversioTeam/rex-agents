import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyAdapter } from "./agy.js";
import { aiderAdapter } from "./aider.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { createDeclarativeAdapter } from "./declarative.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { DeclarativeAdapterManifest, HarnessAdapter } from "./types.js";

export const BUILTIN_ADAPTERS: readonly HarnessAdapter[] = [
  claudeAdapter,
  codexAdapter,
  agyAdapter,
  piAdapter,
  opencodeAdapter,
  aiderAdapter,
];

export function getUserAdaptersDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdgConfig, "rex-agents", "adapters");
}

function readManifest(path: string): HarnessAdapter {
  const st = statSync(path);
  if (!st.isFile()) throw new Error("Expected a regular adapter file");
  if ((st.mode & 0o022) !== 0) throw new Error("group/world-writable adapter manifest. Run chmod 600 on this file.");
  let manifest: DeclarativeAdapterManifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Cannot read valid JSON from adapter file");
  }
  return createDeclarativeAdapter(manifest);
}

function registerNames(adapter: HarnessAdapter, taken: ReadonlySet<string>): string[] {
  const names = [adapter.id, ...adapter.aliases].map(name => name.trim().toLowerCase());
  const collision = names.find((name, i) => taken.has(name) || names.indexOf(name) !== i);
  if (collision !== undefined) throw new Error(`Name "${collision}" collides with existing adapter or alias`);
  return names;
}

/** Check a candidate against the actual registry, without launching any executable. */
export function checkAdapterFile(path: string, env: NodeJS.ProcessEnv = process.env) {
  const adapter = readManifest(path);
  const others = loadDeclarativeUserAdapters(env, path);
  registerNames(adapter, new Set([...BUILTIN_ADAPTERS, ...others.adapters].flatMap(a =>
    [a.id, ...a.aliases].map(n => n.toLowerCase()))));
  const warnings = others.warnings;
  const installed = Boolean(adapter.resolveBinary(env));
  if (!installed) warnings.push("Executable missing locally. Check binaryNames, PATH and envOverrideVar.");
  const interactive = adapter.capabilities.interactiveTui;
  if (interactive && !adapter.readComposer) warnings.push("No promptPrefix. Verify editor recognition before pane delivery.");
  if (!adapter.capabilities.enforcesReadOnlyFlags) warnings.push("Read-only requests are advisory.");
  return { ok: true, id: adapter.id, installed, interactive, headless: adapter.capabilities.headlessExec,
    composer: Boolean(adapter.readComposer), warnings };
}

/**
 * Load safe declarative JSON adapters from `~/.config/rex-agents/adapters/*.json`.
 * Skips world- or group-writable files and refuses duplicate built-in IDs.
 * Note: Arbitrary `.mjs` code loading via env vars is intentionally disabled to prevent
 * local privilege-escalation / supply-chain injection across allow-listed agent sessions.
 */
export function loadDeclarativeUserAdapters(env?: NodeJS.ProcessEnv, exclude?: string): {
  adapters: HarnessAdapter[];
  warnings: string[];
} {
  const dir = getUserAdaptersDir(env);
  if (!existsSync(dir)) return { adapters: [], warnings: [] };

  const adapters: HarnessAdapter[] = [];
  const warnings: string[] = [];
  const reservedIds = new Set<string>();
  for (const b of BUILTIN_ADAPTERS) {
    reservedIds.add(b.id);
    for (const al of b.aliases) reservedIds.add(al);
  }

  let files: string[];
  try {
    files = readdirSync(dir).sort();
  } catch {
    return { adapters, warnings: [`Cannot read adapters directory: ${dir}`] };
  }
  let excludedPath = exclude && realpathSync(exclude);
  for (const fn of files) {
    if (!fn.endsWith(".json")) continue;
    const fullPath = join(dir, fn);
    try {
      // Contributors often symlink a source manifest into the registry.
      // Exclude one installation only. A second registration must still collide.
      if (excludedPath && realpathSync(fullPath) === excludedPath) {
        excludedPath = undefined;
        continue;
      }
      const adapter = readManifest(fullPath);
      const names = registerNames(adapter, reservedIds);
      for (const name of names) reservedIds.add(name);
      adapters.push(adapter);
    } catch (err: unknown) {
      warnings.push(`Failed loading declarative adapter ${fullPath}: ${(err as Error).message}`);
    }
  }

  return { adapters, warnings };
}

export class AdapterRegistry {
  private readonly byId = new Map<string, HarnessAdapter>();
  private readonly ordered: HarnessAdapter[] = [];
  readonly warnings: string[] = [];

  constructor(adapters?: readonly HarnessAdapter[], opts?: { loadUserDeclarative?: boolean; env?: NodeJS.ProcessEnv }) {
    for (const ad of adapters ?? BUILTIN_ADAPTERS) {
      this.register(ad);
    }
    if (opts?.loadUserDeclarative !== false && !adapters) {
      const userLoaded = loadDeclarativeUserAdapters(opts?.env);
      this.warnings.push(...userLoaded.warnings);
      for (const ad of userLoaded.adapters) {
        this.register(ad);
      }
    }
  }

  register(adapter: HarnessAdapter): void {
    const names = registerNames(adapter, new Set(this.byId.keys()));
    this.ordered.push(adapter);
    for (const name of names) this.byId.set(name, adapter);
  }

  list(): readonly HarnessAdapter[] {
    return this.ordered;
  }

  get(idOrAlias: string): HarnessAdapter | undefined {
    return this.byId.get(idOrAlias.trim().toLowerCase());
  }
}
