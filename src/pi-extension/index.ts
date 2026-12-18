import { registerPaneSession } from "../rex/state.js";

const REGISTERED_APIS_KEY = Symbol.for("diversio.rex-agents.pi-extension.registered-apis.v2");
const ACTIVE_TOKEN_KEY = Symbol.for("diversio.rex-agents.pi-extension.active-token.v2");

interface PiSessionContextLike {
  mode?: string;
  cwd?: string;
  sessionManager?: {
    getSessionId?: () => unknown;
    getSessionFile?: () => unknown;
  };
}

interface PiExtensionApiLike {
  on(event: string, handler: (eventData: unknown, ctx: PiSessionContextLike) => void | Promise<void>): void;
}

/**
 * Lightweight Pi extension for `@diversio/rex-agents`.
 *
 * Design notes (verified against `@earendil-works/pi-coding-agent` 1.7+ / 1.9+):
 * 1. Pi 1.7+ already emits native OSC 7501 (`program_status`) and OSC 7577 (`program_resume`)
 *    sequences via `@earendil-works/pi-tui`. We intentionally DO NOT double-emit OSC sequences,
 *    and we NEVER write to `process.stdout` so `pi --mode rpc`, `pi --mode json`, and `pi -p`
 *    stay 100% pure JSON/text streams.
 * 2. When running interactively inside a Rex pane (`process.env.REX_BLOCK` set), this extension
 *    publishes exact `{ blockId, pid, sessionId, transcriptPath, cwd }` records to the private
 *    `$XDG_STATE_HOME/rex-agents/registry/` directory on session start, turn start, and turn end,
 *    giving `rex-agents list`, `peek`, and `ask` 100% `exact` transcript binding even when
 *    multiple Pi panes share the same directory or switch `/tree` / `/fork` branches.
 * 3. Uses a per-API `WeakSet` plus a shared `v2` active-owner token cleared on `session_shutdown`
 *    so `/reload` cleanly re-registers listeners while preventing duplicate registry writes when
 *    both `agent-skills-marketplace` and `@diversio/rex-agents` are loaded together.
 */
export default function rexAgentsPiExtension(pi: PiExtensionApiLike): void {
  const g = globalThis as Record<symbol, unknown>;
  let registeredApis = g[REGISTERED_APIS_KEY] as WeakSet<object> | undefined;
  if (!registeredApis) {
    registeredApis = new WeakSet<object>();
    g[REGISTERED_APIS_KEY] = registeredApis;
  }
  if (registeredApis.has(pi)) return;
  registeredApis.add(pi);

  const ownerToken = Symbol("rex-agents-pi-instance");
  g[ACTIVE_TOKEN_KEY] = ownerToken;

  const blockId = process.env.REX_BLOCK?.trim();
  if (!blockId) return;

  let active = true;

  const syncRegistration = (ctx?: PiSessionContextLike): void => {
    if (!active || g[ACTIVE_TOKEN_KEY] !== ownerToken) return;
    if (ctx?.mode && ctx.mode !== "tui" && ctx.mode !== "interactive") return;
    if (!process.stdout.isTTY && !process.stderr.isTTY) return;

    const sessionId = ctx?.sessionManager?.getSessionId?.();
    const sessionFile = ctx?.sessionManager?.getSessionFile?.();
    if (typeof sessionId !== "string" || !sessionId) return;

    try {
      registerPaneSession({
        blockId,
        pid: process.pid,
        harness: "pi",
        sessionId,
        transcriptPath: typeof sessionFile === "string" && sessionFile ? sessionFile : undefined,
        cwd: ctx?.cwd || process.cwd(),
      });
    } catch {
      // Never disrupt interactive Pi sessions if state registration fails.
    }
  };

  pi.on("session_start", (_ev, ctx) => syncRegistration(ctx));
  pi.on("agent_start", (_ev, ctx) => syncRegistration(ctx));
  pi.on("agent_end", (_ev, ctx) => syncRegistration(ctx));
  pi.on("session_shutdown", () => {
    active = false;
    if (g[ACTIVE_TOKEN_KEY] === ownerToken) {
      g[ACTIVE_TOKEN_KEY] = undefined;
    }
  });
}
