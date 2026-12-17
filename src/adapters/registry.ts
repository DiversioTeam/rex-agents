import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

/**
 * Load safe declarative JSON adapters from `~/.config/rex-agents/adapters/*.json`.
 * Skips world- or group-writable files and refuses duplicate built-in IDs.
 * Note: Arbitrary `.mjs` code loading via env vars is intentionally disabled to prevent
 * local privilege-escalation / supply-chain injection across allow-listed agent sessions.
 */
export function loadDeclarativeUserAdapters(env?: NodeJS.ProcessEnv): {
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

  for (const fn of readdirSync(dir).sort()) {
    if (!fn.endsWith(".json")) continue;
    const fullPath = join(dir, fn);
    try {
      const st = statSync(fullPath);
      if ((st.mode & 0o022) !== 0) {
        warnings.push(`Skipping group/world-writable adapter manifest: ${fullPath}`);
        continue;
      }
      const manifest = JSON.parse(readFileSync(fullPath, "utf8")) as DeclarativeAdapterManifest;
      if (reservedIds.has(manifest.id)) {
        warnings.push(`Skipping declarative adapter "${manifest.id}" (${fullPath}): collides with existing adapter`);
        continue;
      }
      const adapter = createDeclarativeAdapter(manifest);
      reservedIds.add(adapter.id);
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
    this.ordered.push(adapter);
    this.byId.set(adapter.id.toLowerCase(), adapter);
    for (const alias of adapter.aliases) {
      this.byId.set(alias.toLowerCase(), adapter);
    }
  }

  list(): readonly HarnessAdapter[] {
    return this.ordered;
  }

  get(idOrAlias: string): HarnessAdapter | undefined {
    return this.byId.get(idOrAlias.trim().toLowerCase());
  }
}
