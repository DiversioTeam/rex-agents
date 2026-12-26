import "./support/own-home.js";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createDeclarativeAdapter } from "../src/adapters/declarative.js";
import { getRemoteBinaryEnvVar } from "../src/adapters/helpers.js";
import { codexAdapter } from "../src/adapters/codex.js";
import { piAdapter } from "../src/adapters/pi.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import {
  askPeer,
  buildQuestionEndMarker,
  buildReplySentinel,
  getPeerRequestResult,
  waitForPeerRequest,
} from "../src/core/ask.js";
import {
  discoverAgents,
  discoverAgentsAcrossHosts,
  resolveTargetPeer,
} from "../src/core/discovery.js";
import { fanoutPeers } from "../src/core/fanout.js";
import { peekPeer } from "../src/core/peek.js";
import { closeLeasedPanes, spawnPeerInRex } from "../src/core/spawn.js";
import {
  buildMcpClientConfigSnippet,
  createMcpDispatcher,
  MCP_TOOLS,
  runMcpStdioServer,
} from "../src/mcp/server.js";
import {
  CliRexClient,
  type NewPaneResult,
  type RexBlockModes,
  type RexBlockProcess,
  type RexBlockSummary,
  type RexClient,
  type RexHostsResponse,
  type RexResumeRecord,
  type RexSessionInspect,
  type RexSessionSummary,
  type RexWhoami,
  type RexWindowSummary,
} from "../src/rex/client.js";
import type { Osc7501Record } from "../src/rex/osc.js";
import {
  createPreSpawnLease,
  getProcessStartSignature,
  listActiveLeases,
  listPaneAliases,
  normalizeAliasName,
  readRequestRecord,
  registerPaneSession,
  removePaneAlias,
  saveRequestRecord,
  saveRequestRecordAtomic,
  setPaneAlias,
  updateLease,
} from "../src/rex/state.js";

class MockRexServer implements RexClient {
  readonly binaryPath = "/fake/rex";
  readonly server?: string;
  who: RexWhoami;
  sessions: RexSessionSummary[];
  windows: RexWindowSummary[];
  blocks: RexBlockSummary[] = [];
  processes = new Map<string, RexBlockProcess>();
  statuses = new Map<string, Osc7501Record[]>();
  resumes = new Map<string, RexResumeRecord[]>();
  titles = new Map<string, string>();
  screens = new Map<string, string>();
  closedBlocks: string[] = [];
  openedWindows: Array<{
    name: string;
    cwd: string;
    command?: readonly string[];
  }> = [];
  openedSplits: Array<{
    anchorBlockId: string;
    cwd: string;
    command?: readonly string[];
  }> = [];
  hostsResponse: RexHostsResponse = { home: null, hosts: [], warnings: [] };
  remoteClients = new Map<string, RexClient | (() => RexClient)>();
  onSubmit?: (blockId: string, text: string) => void;
  onCaptureBlock?: (blockId: string) => void;
  onCloseBlock?: (blockId: string) => void;
  onGetBlockProcess?: (blockId: string) => RexBlockProcess;
  onOpenWindow?: (opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    command?: readonly string[];
  }) => NewPaneResult;
  onOpenSplit?: (opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    cwd: string;
    command?: readonly string[];
  }) => NewPaneResult;

  constructor(opts?: {
    server?: string;
    instanceId?: string;
    hostId?: string;
    callerBlockId?: string;
  }) {
    this.server = opts?.server;
    this.who = {
      instance_id: opts?.instanceId ?? (opts?.server ? `inst-${opts.server}` : "inst-local"),
      host_id: opts?.hostId ?? (opts?.server ? `host-${opts.server}` : "host-local"),
      rex_version: "1.0.2-preview.3",
      endpoint: opts?.server ? `${opts.server}:7421` : "unix:///tmp/rex.sock",
      session_id: "session:1",
      window_id: opts?.server ? undefined : "window:caller",
      block_id: opts?.server ? undefined : opts?.callerBlockId ?? "block:caller",
    };
    this.sessions = [{ session_id: "session:1", label: "main" }];
    this.windows = opts?.server
      ? [{ window_id: "window:remote-1", label: "Remote Tab" }]
      : [
          { window_id: "window:caller", label: "Caller Tab" },
          { window_id: "window:peer", label: "Peer Tab" },
        ];
  }

  listHosts(): RexHostsResponse {
    return this.hostsResponse;
  }

  forServer(server?: string): RexClient {
    if (!server || server === "local") return this;
    const entry = this.remoteClients.get(server);
    if (!entry) throw new Error(`Remote host "${server}" is unreachable`);
    return typeof entry === "function" ? entry() : entry;
  }

  whoami(): RexWhoami {
    return this.who;
  }
  listSessions(): RexSessionSummary[] {
    return this.sessions;
  }
  listWindows(): RexWindowSummary[] {
    return this.windows;
  }
  inspectSession(sessionId: string): RexSessionInspect {
    return { session_id: sessionId, active_window_id: this.windows[0]?.window_id, windows: this.windows };
  }
  listBlocks(): RexBlockSummary[] {
    return this.blocks;
  }
  getBlockProcess(blockId: string): RexBlockProcess {
    if (this.onGetBlockProcess) return this.onGetBlockProcess(blockId);
    return this.processes.get(blockId) ?? {};
  }
  getBlockProgramStatus(blockId: string): Osc7501Record[] {
    return this.statuses.get(blockId) ?? [];
  }
  getBlockResumeRecords(blockId: string): RexResumeRecord[] {
    return this.resumes.get(blockId) ?? [];
  }
  getBlockTitle(blockId: string): string {
    return this.titles.get(blockId) ?? "";
  }
  getBlockModes(): RexBlockModes {
    return { screen: "primary" };
  }
  captureBlock(blockId: string, opts?: { trim?: boolean; maxChars?: number }): string {
    this.onCaptureBlock?.(blockId);
    const out = this.screens.get(blockId) ?? "";
    const cap = opts?.maxChars ?? 65_536;
    return out.length > cap ? out.slice(-cap) : out;
  }
  submitText(blockId: string, text: string): void {
    this.onSubmit?.(blockId, text);
  }
  openWindow(opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    command?: readonly string[];
  }): NewPaneResult {
    this.openedWindows.push({
      name: opts.name,
      cwd: opts.cwd,
      command: opts.command,
    });
    if (this.onOpenWindow) return this.onOpenWindow(opts);
    return { window_id: "window:spawned", block_ids: ["block:spawned-1"] };
  }
  openSplit(opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    cwd: string;
    command?: readonly string[];
  }): NewPaneResult {
    this.openedSplits.push({
      anchorBlockId: opts.anchorBlockId,
      cwd: opts.cwd,
      command: opts.command,
    });
    if (this.onOpenSplit) return this.onOpenSplit(opts);
    return { block_ids: ["block:split-1"] };
  }
  closeBlock(blockId: string): void {
    if (this.onCloseBlock) {
      this.onCloseBlock(blockId);
      return;
    }
    this.closedBlocks.push(blockId);
  }
  closeWindow(): void {}
}

function attachClaudePane(
  srv: MockRexServer,
  opts: {
    blockId: string;
    windowId: string;
    pid: number;
    cwd: string;
    state?: "idle" | "done" | "working" | "blocked";
    msg?: string;
    kind?: string;
    screen?: string;
    title?: string;
  },
): void {
  srv.blocks.push({
    block_id: opts.blockId,
    window_id: opts.windowId,
    creator_name: "com.superlogical.terminal",
    host_id: srv.who.host_id,
  });
  srv.processes.set(opts.blockId, {
    foreground: { pid: opts.pid, name: "claude", cwd: opts.cwd },
  });
  srv.statuses.set(opts.blockId, [
    {
      owner: { pid: opts.pid, name: "claude" },
      id: "root",
      state: opts.state ?? "idle",
      kind: opts.kind,
      msg: opts.msg ?? "ready",
    },
  ]);
  if (opts.screen) srv.screens.set(opts.blockId, opts.screen);
  if (opts.title) srv.titles.set(opts.blockId, opts.title);
}

test("Pane aliases: validation, private storage, stale-alias safety, self refusal, spawn --as, and close cleanup", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-alias-"));
  const stateDir = join(tmp, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    assert.equal(normalizeAliasName("@Reviewer-1"), "reviewer-1");
    assert.equal(normalizeAliasName("backend_api"), "backend_api");
    assert.throws(() => normalizeAliasName("all"), /Invalid alias/);
    assert.throws(() => normalizeAliasName("@self"), /Invalid alias/);
    assert.throws(() => normalizeAliasName("@new"), /Invalid alias/);
    assert.throws(() => normalizeAliasName("bad space"), /Invalid alias/);

    const rex = new MockRexServer();
    rex.windows.push({ window_id: "window:decoy", label: "stale-alias" });
    const cwd = process.cwd();
    attachClaudePane(rex, { blockId: "block:caller", windowId: "window:caller", pid: 1001, cwd });
    attachClaudePane(rex, {
      blockId: "block:peer-1",
      windowId: "window:peer",
      pid: 2001,
      cwd,
      screen: "Claude output for peer-1\n❯ ",
    });
    attachClaudePane(rex, {
      blockId: "block:decoy",
      windowId: "window:decoy",
      pid: 2002,
      cwd,
      screen: "Decoy pane\n❯ ",
    });

    const rec = await setPaneAlias(
      {
        alias: "@Reviewer",
        blockId: "block:peer-1",
        serverInstanceId: rex.who.instance_id,
        hostId: rex.who.host_id,
        harness: "claude",
      },
      env,
    );
    assert.equal(rec.alias, "reviewer");
    const mode = statSync(join(stateDir, "aliases.json")).mode & 0o777;
    assert.equal(mode, 0o600);

    // Register a stale alias whose target is closed, while an unrelated window carries the same label.
    await setPaneAlias(
      {
        alias: "@stale-alias",
        blockId: "block:closed-missing",
        serverInstanceId: rex.who.instance_id,
        hostId: rex.who.host_id,
        harness: "claude",
      },
      env,
    );

    // Also alias caller pane and ensure both @self-alias and bare self-alias are refused as targets.
    await setPaneAlias(
      {
        alias: "@me",
        blockId: "block:caller",
        serverInstanceId: rex.who.instance_id,
        hostId: rex.who.host_id,
        harness: "claude",
      },
      env,
    );

    const registry = new AdapterRegistry();
    const disc = discoverAgents(rex, registry, { includeSelf: true, env });
    const peerEntry = disc.agents.find((a) => a.blockId === "block:peer-1");
    assert.deepEqual(peerEntry?.aliases, ["reviewer"]);

    assert.equal(resolveTargetPeer(disc, registry, "@reviewer").blockId, "block:peer-1");
    assert.equal(resolveTargetPeer(disc, registry, "reviewer").blockId, "block:peer-1");
    assert.throws(() => resolveTargetPeer(disc, registry, "@me"), /caller's own pane/);
    assert.throws(() => resolveTargetPeer(disc, registry, "me"), /caller's own pane/);

    // Stale registered alias MUST NOT fall back to the unrelated "stale-alias" decoy window!
    assert.throws(
      () => resolveTargetPeer(disc, registry, "@stale-alias"),
      /closed or outside current discovery scope/,
    );
    assert.throws(
      () => resolveTargetPeer(disc, registry, "stale-alias"),
      /closed or outside current discovery scope/,
    );

    // Refuses to close an unleased human pane even when addressed via @alias!
    const refusedClose = await closeLeasedPanes(rex, { blockIds: ["@reviewer"], env });
    assert.equal(refusedClose.closedBlocks.length, 0);
    assert.equal(refusedClose.skipped.length, 1);
    assert.match(refusedClose.skipped[0]!.reason, /unleased pane/);

    // Spawn with --as registers @worker alias and names window `@worker`, then close @worker cleans up both!
    const fakeAdapter: HarnessAdapter = {
      id: "claude",
      displayName: "Claude Code",
      aliases: [],
      testedVersions: "test",
      capabilities: {
        interactiveTui: true,
        headlessExec: false,
        structuredTranscript: "none",
        osc7501Support: "native",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: true,
        enforcesSubagentFlags: false,
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      resolveBinary: () => ({ executable: "/usr/local/bin/claude", prefixArgs: [], source: "path" }),
      detectProcess: (snap) =>
        snap.process.foreground?.name === "claude"
          ? { adapterId: "claude", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "claude",
        status: "unavailable",
        confidence: "none",
        evidence: "none",
      }),
      readTranscript: () => ({ turns: [], isIdle: true, hasPendingSubagents: false, cursor: {} }),
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: ["/usr/local/bin/claude", "--permission-mode", "plan"],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    };
    const customReg = new AdapterRegistry([fakeAdapter], { loadUserDeclarative: false });

    rex.onOpenWindow = () => {
      attachClaudePane(rex, {
        blockId: "block:spawned-worker",
        windowId: "window:worker",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:worker", block_ids: ["block:spawned-worker"] };
    };

    const sp = await spawnPeerInRex(rex, customReg, {
      harness: "claude",
      alias: "@Worker",
      permissionProfile: "read-only",
      cwd,
      env,
    });
    assert.equal(sp.alias, "worker");
    assert.equal(rex.openedWindows[0]?.name, "@worker");
    assert.ok(listPaneAliases({ blockId: "block:spawned-worker" }, env).some((a) => a.alias === "worker"));

    // Transient connection error AND host lookup failure ("remote host not found") retain lease AND alias!
    rex.onCloseBlock = () => {
      throw new Error("ECONNREFUSED dial unix /tmp/rex.sock");
    };
    const transientRes = await closeLeasedPanes(rex, { blockIds: ["@worker"], env });
    assert.equal(transientRes.closedBlocks.length, 0);
    assert.match(transientRes.skipped[0]?.reason ?? "", /retained/);
    assert.equal(listActiveLeases({ blockId: "block:spawned-worker" }, env).length, 1);
    assert.equal(listPaneAliases({ blockId: "block:spawned-worker" }, env).length, 1);

    rex.onCloseBlock = () => {
      throw new Error("remote host not found");
    };
    const hostLookupRes = await closeLeasedPanes(rex, { blockIds: ["@worker"], env });
    assert.equal(hostLookupRes.closedBlocks.length, 0);
    assert.match(hostLookupRes.skipped[0]?.reason ?? "", /retained/);
    assert.equal(listActiveLeases({ blockId: "block:spawned-worker" }, env).length, 1);
    assert.equal(listPaneAliases({ blockId: "block:spawned-worker" }, env).length, 1);

    // Leased worker MUST NOT close itself through its own @alias or blockId!
    const selfEnv: NodeJS.ProcessEnv = { ...env, REX_BLOCK: "block:spawned-worker" };
    const selfClose = await closeLeasedPanes(rex, { blockIds: ["@worker"], env: selfEnv });
    assert.equal(selfClose.closedBlocks.length, 0);
    assert.match(selfClose.skipped[0]?.reason ?? "", /caller's own active Rex pane/);
    assert.equal(rex.closedBlocks.length, 0);
    assert.equal(listActiveLeases({ blockId: "block:spawned-worker" }, env).length, 1);

    rex.onCloseBlock = undefined;
    const closed = await closeLeasedPanes(rex, { blockIds: ["@worker"], env });
    assert.deepEqual(closed.closedBlocks, ["block:spawned-worker"]);
    assert.deepEqual(rex.closedBlocks, ["block:spawned-worker"]);
    assert.equal(listPaneAliases({ blockId: "block:spawned-worker" }, env).length, 0);

    // Spawn boot timeout while harness is still `working` MUST mark lease `needs_human`,
    // register NO alias, AND prevent `peek @slow-boot` via window-label fallback!
    rex.windows.push({ window_id: "window:slow", label: "@slow-boot" });
    rex.onOpenWindow = () => {
      attachClaudePane(rex, {
        blockId: "block:slow-boot",
        windowId: "window:slow",
        pid: process.pid,
        cwd,
        state: "working",
        screen: "Starting...",
      });
      return { window_id: "window:slow", block_ids: ["block:slow-boot"] };
    };
    await assert.rejects(
      () =>
        spawnPeerInRex(rex, customReg, {
          harness: "claude",
          alias: "@slow-boot",
          permissionProfile: "read-only",
          cwd,
          bootTimeoutMs: 600,
          env,
        }),
      /Timed out waiting/,
    );
    assert.equal(listPaneAliases({ blockId: "block:slow-boot" }, env).length, 0);
    assert.equal(
      listActiveLeases({ blockId: "block:slow-boot" }, env)[0]?.status,
      "needs_human",
    );
    assert.throws(
      () => peekPeer(rex, customReg, { target: "@slow-boot", allowScreenFallback: true, env }),
      /No peer agent matched alias/,
    );

    assert.equal(await removePaneAlias("@reviewer", { serverInstanceId: rex.who.instance_id }, env), true);
    assert.equal(await removePaneAlias("@reviewer", { serverInstanceId: rex.who.instance_id }, env), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Cross-host Rex: --server + --shell=none barrier, remote scope, completion safety, non-OSC, ownership, and CLI peek", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-host-"));
  const stateDir = join(tmp, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller-A",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    // 1. Verify CliRexClient forwards `--server <host>`, omits it for `hosts --json`,
    //    AND always enforces `--shell=none` on BOTH remote openWindow and remote openSplit!
    const fakeRexBin = join(tmp, "fake-rex");
    const argLog = join(tmp, "rex-args.log");
    writeFileSync(
      fakeRexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify(args) + "\\n");
if (args.includes("hosts")) {
  console.log(JSON.stringify({ home: null, hosts: [{ label: "mac-mini", endpoint: "10.0.0.5:7421", reached: true }], warnings: [] }));
} else if (args.includes("whoami")) {
  const srvIdx = args.indexOf("--server");
  const isRemote = srvIdx !== -1;
  console.log(JSON.stringify({
    instance_id: isRemote ? "inst-remote" : "inst-local-cli",
    host_id: isRemote ? "host-remote" : "host-local-cli",
    rex_version: "1.0.2",
  }));
} else if (args.includes("ls") && !args.includes("window") && !args.includes("block")) {
  console.log(JSON.stringify({ sessions: [{ session_id: "session:r1", label: "main" }] }));
} else if (args.includes("session") && args.includes("inspect")) {
  console.log(JSON.stringify({ session_id: "session:r1", windows: [{ window_id: "window:r1", label: "Remote Tab" }] }));
} else if (args.includes("block") && args.includes("ls")) {
  console.log(JSON.stringify({ blocks: [{ block_id: "block:r-cli", window_id: "window:r1", creator_name: "com.superlogical.terminal", host_id: "host-remote" }] }));
} else if (args.includes("process")) {
  console.log(JSON.stringify({ foreground: { pid: 9001, name: "claude", cwd: "/srv/remote/project" } }));
} else if (args.includes("program_status")) {
  console.log(JSON.stringify({ records: [{ owner: { pid: 9001, name: "claude" }, id: "root", state: "idle", msg: "ready" }] }));
} else if (args.includes("program_resume_records")) {
  console.log(JSON.stringify({ records: [] }));
} else if (args.includes("title")) {
  console.log(JSON.stringify({ title: "Remote Claude" }));
} else if (args.includes("capture")) {
  console.log("CLI remote screen fallback content (--read-only audit)");
} else if (args.includes("window") && args.includes("new")) {
  console.log(JSON.stringify({ window_id: "window:rn", block_ids: ["block:rn1"] }));
} else if (args.includes("split")) {
  console.log(JSON.stringify({ block_ids: ["block:rs1"] }));
} else {
  console.log("{}");
}
`,
      "utf8",
    );
    chmodSync(fakeRexBin, 0o755);

    const cliRemote = new CliRexClient({ binaryPath: fakeRexBin, server: "mac-mini" });
    assert.equal(cliRemote.server, "mac-mini");
    assert.equal(cliRemote.whoami().instance_id, "inst-remote");
    assert.equal(cliRemote.listHosts().hosts?.[0]?.label, "mac-mini");
    cliRemote.openWindow({
      sessionId: "session:r1",
      name: "@remote",
      cwd: "/srv/app",
      command: ["/usr/local/bin/claude", "--permission-mode", "plan"],
    });
    cliRemote.openSplit({
      anchorBlockId: "block:r-cli",
      direction: "right",
      cwd: "/srv/app",
      command: ["/usr/local/bin/claude", "--permission-mode", "plan"],
    });
    const loggedCalls = readFileSync(argLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    const winCall = loggedCalls.find((a) => a.includes("window") && a.includes("new"));
    const splitCall = loggedCalls.find((a) => a.includes("split"));
    assert.ok(winCall?.includes("--shell=none"), "remote openWindow must enforce --shell=none");
    assert.ok(winCall?.includes("/usr/local/bin/claude"), "remote openWindow must pass absolute binary");
    assert.ok(splitCall?.includes("--shell=none"), "remote openSplit must enforce --shell=none");
    assert.ok(splitCall?.includes("/usr/local/bin/claude"), "remote openSplit must pass absolute binary");

    // Verify missing --host / --server / -H values fail with a usage error and ZERO Rex calls!
    const cliEntry = join(process.cwd(), "dist", "src", "cli.js");
    const callsBeforeBadHost = readFileSync(argLog, "utf8").trim().split("\n").length;
    for (const badArgs of [
      ["close", "--host"],
      ["close", "--server"],
      ["close", "-H"],
      ["close", "--host="],
      ["close", "--host", "--mine"],
    ]) {
      assert.throws(
        () =>
          execFileSync(process.execPath, [cliEntry, ...badArgs], {
            env: { ...env, REX_CLI_PATH: fakeRexBin },
            stdio: ["ignore", "pipe", "pipe"],
          }),
        /requires a/,
      );
    }
    const callsAfterBadHost = readFileSync(argLog, "utf8").trim().split("\n").length;
    assert.equal(callsAfterBadHost, callsBeforeBadHost, "missing host flag must make zero Rex calls");

    // Verify `close --json --host` routes parser errors through the JSON formatter with zero Rex calls!
    const badJsonRun = spawnSync(process.execPath, [cliEntry, "close", "--json", "--host"], {
      env: { ...env, REX_CLI_PATH: fakeRexBin },
      encoding: "utf8",
    });
    assert.equal(badJsonRun.status, 1);
    const badJsonParsed = JSON.parse(badJsonRun.stdout) as { ok: boolean; error: string };
    assert.equal(badJsonParsed.ok, false);
    assert.match(badJsonParsed.error, /requires a value/);
    assert.equal(readFileSync(argLog, "utf8").trim().split("\n").length, callsBeforeBadHost);

    // Verify `--` stops flag scanning so positional `--json` does NOT switch output to JSON!
    const adaptersAfterSep = spawnSync(process.execPath, [cliEntry, "adapters", "--", "--json"], {
      env: { ...env, REX_CLI_PATH: fakeRexBin },
      encoding: "utf8",
    });
    assert.equal(adaptersAfterSep.status, 0);
    assert.throws(() => JSON.parse(adaptersAfterSep.stdout), "adapters -- --json must emit human text, not JSON");
    assert.match(adaptersAfterSep.stdout, /claude/);

    const adaptersJsonFlag = spawnSync(process.execPath, [cliEntry, "adapters", "--json"], {
      env: { ...env, REX_CLI_PATH: fakeRexBin },
      encoding: "utf8",
    });
    assert.equal(adaptersJsonFlag.status, 0);
    assert.ok(Array.isArray((JSON.parse(adaptersJsonFlag.stdout) as { adapters?: unknown[] }).adapters));

    // Verify `--search '--read-only'` and `--search=--read-only` both match hyphen-prefixed regexes!
    const peekSearchSpace = spawnSync(
      process.execPath,
      [cliEntry, "peek", "block:r-cli", "--host", "mac-mini", "--cwd", "/srv/remote/project", "--search", "--read-only", "--json"],
      { env: { ...env, REX_CLI_PATH: fakeRexBin }, encoding: "utf8" },
    );
    assert.equal(peekSearchSpace.status, 0, peekSearchSpace.stderr);
    const peekSearchEq = spawnSync(
      process.execPath,
      [cliEntry, "peek", "block:r-cli", "--host", "mac-mini", "--cwd", "/srv/remote/project", "--search=--read-only", "--json"],
      { env: { ...env, REX_CLI_PATH: fakeRexBin }, encoding: "utf8" },
    );
    assert.equal(peekSearchEq.status, 0, peekSearchEq.stderr);
    const spaceTurns = (JSON.parse(peekSearchSpace.stdout) as { turns: Array<{ text: string }> }).turns;
    const eqTurns = (JSON.parse(peekSearchEq.stdout) as { turns: Array<{ text: string }> }).turns;
    assert.equal(spaceTurns.length, 1);
    assert.match(spaceTurns[0]!.text, /--read-only audit/);
    assert.deepEqual(spaceTurns, eqTurns);

    // Verify `close --alias reviewer` and `close --as reviewer` are rejected before lease selection
    // (0 close calls), while `close @reviewer` closes ONLY the aliased pane!
    const cliCloseLease1 = await createPreSpawnLease(
      {
        hostId: "host-local-cli",
        serverInstanceId: "inst-local-cli",
        sessionId: "session:r1",
        harness: "claude",
        cwd: process.cwd(),
        ownerBlockId: "block:owner-1",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      cliCloseLease1.leaseId,
      { status: "active", blockId: "block:cli-close-1", spawnedPid: 9001 },
      env,
    );
    const cliCloseLease2 = await createPreSpawnLease(
      {
        hostId: "host-local-cli",
        serverInstanceId: "inst-local-cli",
        sessionId: "session:r1",
        harness: "claude",
        cwd: process.cwd(),
        ownerBlockId: "block:owner-2",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      cliCloseLease2.leaseId,
      { status: "active", blockId: "block:cli-close-2", spawnedPid: 9001 },
      env,
    );
    await setPaneAlias(
      {
        alias: "@reviewer",
        blockId: "block:cli-close-1",
        serverInstanceId: "inst-local-cli",
        hostId: "host-local-cli",
        harness: "claude",
      },
      env,
    );
    const countCliCloseCalls = () =>
      readFileSync(argLog, "utf8")
        .trim()
        .split("\n")
        .filter((l) => {
          const a = JSON.parse(l) as string[];
          return a.includes("close");
        }).length;
    const closesBeforeBadFlags = countCliCloseCalls();
    for (const badCloseArgs of [
      ["close", "--alias", "reviewer"],
      ["close", "--as", "reviewer"],
    ]) {
      const r = spawnSync(process.execPath, [cliEntry, ...badCloseArgs], {
        env: { ...env, REX_CLI_PATH: fakeRexBin },
        encoding: "utf8",
      });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /not supported by `close`/);
    }
    assert.equal(countCliCloseCalls(), closesBeforeBadFlags, "close --alias/--as must make zero close calls");
    const goodAliasClose = spawnSync(process.execPath, [cliEntry, "close", "@reviewer", "--json"], {
      env: { ...env, REX_CLI_PATH: fakeRexBin },
      encoding: "utf8",
    });
    assert.equal(goodAliasClose.status, 0, goodAliasClose.stderr);
    const goodAliasCloseJson = JSON.parse(goodAliasClose.stdout) as { closedBlocks: string[] };
    assert.deepEqual(goodAliasCloseJson.closedBlocks, ["block:cli-close-1"]);
    assert.equal(countCliCloseCalls(), closesBeforeBadFlags + 1, "close @reviewer must close exactly one pane");
    assert.equal(listActiveLeases({ blockId: "block:cli-close-2" }, env).length, 1);

    // Verify `list --host all` prints unreachable-host warnings even when 0 agents are found!
    const fakeEmptyMultiBin = join(tmp, "fake-empty-multi-rex");
    writeFileSync(
      fakeEmptyMultiBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--server")) {
  process.stderr.write("dial tcp 10.0.0.9:7421: connection refused\\n");
  process.exit(1);
}
if (args.includes("hosts")) {
  console.log(JSON.stringify({ home: null, hosts: [{ label: "offline-box", endpoint: "10.0.0.9:7421", reached: false }], warnings: [] }));
} else if (args.includes("whoami")) {
  console.log(JSON.stringify({ instance_id: "inst-empty-local", host_id: "host-local", rex_version: "1.0.2" }));
} else if (args.includes("ls")) {
  console.log(JSON.stringify({ sessions: [] }));
} else {
  console.log("{}");
}
`,
      "utf8",
    );
    chmodSync(fakeEmptyMultiBin, 0o755);
    const emptyMultiRun = spawnSync(process.execPath, [cliEntry, "list", "--host", "all"], {
      env: { ...env, REX_CLI_PATH: fakeEmptyMultiBin },
      encoding: "utf8",
    });
    assert.equal(emptyMultiRun.status, 0);
    assert.match(emptyMultiRun.stderr, /Warning: host "offline-box" unreachable/);

    // Verify compiled CLI `rex-agents peek @peer --host mac-mini --allow-cross-repo` works WITHOUT `--allow-screen`!
    await setPaneAlias(
      {
        alias: "@peer",
        blockId: "block:r-cli",
        serverInstanceId: "inst-remote",
        hostId: "host-remote",
        server: "mac-mini",
        harness: "claude",
      },
      env,
    );
    const cliPeekOut = execFileSync(
      process.execPath,
      [cliEntry, "peek", "@peer", "--host", "mac-mini", "--allow-cross-repo", "--json"],
      { env: { ...env, REX_CLI_PATH: fakeRexBin }, encoding: "utf8" },
    );
    const cliPeekJson = JSON.parse(cliPeekOut) as { fidelity: string; framedOutput: string };
    assert.equal(cliPeekJson.fidelity, "screen_advisory");
    assert.match(cliPeekJson.framedOutput, /CLI remote screen fallback content/);

    // 2. Remote discovery enforces explicit scope (`--allow-cross-repo` or `--cwd <remote-dir>`)
    //    AND preserves caller identity when a host label reaches the local Rex instance!
    const localRex = new MockRexServer({ callerBlockId: "block:caller-A" });
    const remoteRex = new MockRexServer({ server: "mac-mini" });
    const cwd = process.cwd();
    attachClaudePane(localRex, { blockId: "block:caller-A", windowId: "window:caller", pid: 1001, cwd });

    const localAliasRex = new MockRexServer({
      server: "local-alias",
      instanceId: localRex.who.instance_id,
      hostId: localRex.who.host_id,
    });
    localAliasRex.who.block_id = "block:caller-A";
    attachClaudePane(localAliasRex, { blockId: "block:caller-A", windowId: "window:remote-1", pid: 1001, cwd });
    const registry = new AdapterRegistry();
    const aliasSelfDisc = discoverAgents(localAliasRex, registry, { allowCrossRepo: true, includeSelf: true, env });
    assert.equal(aliasSelfDisc.callerBlockId, "block:caller-A");
    assert.throws(
      () => resolveTargetPeer(aliasSelfDisc, registry, "block:caller-A"),
      /caller's own pane/,
    );
    // Same-instance labeled client MUST also enforce local `process.cwd()` repo boundary (no cross-repo via `--cwd`)!
    const otherLocalDir = join(tmp, "other-local-repo");
    mkdirSync(otherLocalDir, { recursive: true });
    attachClaudePane(localAliasRex, {
      blockId: "block:other-local-via-alias",
      windowId: "window:remote-1",
      pid: 1099,
      cwd: otherLocalDir,
      screen: "Other repo via local alias\n❯ ",
    });
    assert.throws(
      () =>
        peekPeer(localAliasRex, registry, {
          target: "block:other-local-via-alias",
          cwdFilter: otherLocalDir,
          allowCrossRepo: false,
          allowScreenFallback: true,
          env,
        }),
      /No peer agent/,
    );
    await assert.rejects(
      () =>
        askPeer(localAliasRex, registry, {
          target: "block:other-local-via-alias",
          prompt: "Should refuse across repos",
          cwdFilter: otherLocalDir,
          allowCrossRepo: false,
          env,
        }),
      /No peer agent/,
    );
    // Same-instance labeled client MUST also enforce `assertWithinLaunchScope` on spawn & fanout
    // BEFORE opening any pane (zero openWindow calls)!
    const localStubAdapter: HarnessAdapter = {
      id: "claude",
      displayName: "Claude Code",
      aliases: [],
      testedVersions: "test",
      capabilities: {
        interactiveTui: true,
        headlessExec: false,
        structuredTranscript: "none",
        osc7501Support: "native",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: true,
        enforcesSubagentFlags: false,
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      resolveBinary: () => ({ executable: "/usr/local/bin/claude", prefixArgs: [], source: "path" }),
      detectProcess: () => null,
      resolveTranscript: () => ({
        adapterId: "claude",
        status: "unavailable",
        confidence: "none",
        evidence: "none",
      }),
      readTranscript: () => ({ turns: [], isIdle: true, hasPendingSubagents: false, cursor: {} }),
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: ["/usr/local/bin/claude", "--permission-mode", "plan"],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    };
    const localStubReg = new AdapterRegistry([localStubAdapter], { loadUserDeclarative: false });
    const localAliasEnv: NodeJS.ProcessEnv = {
      ...env,
      REX_AGENTS_REMOTE_BIN_CLAUDE: "/usr/local/bin/claude",
    };
    await assert.rejects(
      () =>
        spawnPeerInRex(localAliasRex, localStubReg, {
          harness: "claude",
          cwd: otherLocalDir,
          allowCrossRepo: false,
          env: localAliasEnv,
        }),
      /outside-repository directory/,
    );
    await assert.rejects(
      () =>
        fanoutPeers(localAliasRex, localStubReg, {
          harnesses: ["claude"],
          prompt: "Should refuse across repos",
          cwd: otherLocalDir,
          allowCrossRepo: false,
          env: localAliasEnv,
        }),
      /outside-repository directory/,
    );
    assert.equal(localAliasRex.openedWindows.length, 0, "refused local-alias launch must make zero Rex open calls");

    // Same-instance labeled client MUST preserve local `file_drop` reply collection (not switch to screen-only)!
    attachClaudePane(localAliasRex, {
      blockId: "block:local-peer-via-alias",
      windowId: "window:remote-1",
      pid: 1088,
      cwd,
      screen: "❯ ",
    });
    localAliasRex.onSubmit = (_blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      const dropPath = join(stateDir, "replies", `${reqId}.md`);
      writeFileSync(dropPath, `Local file-drop reply via alias\n${buildReplySentinel(reqId)}\n`, "utf8");
    };
    const sameInstanceAsk = await askPeer(localAliasRex, registry, {
      target: "block:local-peer-via-alias",
      prompt: "Verify local file_drop through label",
      waitReplyMs: 4000,
      env,
    });
    assert.equal(sameInstanceAsk.status, "completed");
    assert.equal(sameInstanceAsk.fidelity, "file_drop");
    assert.match(sameInstanceAsk.replyMarkdown ?? "", /Local file-drop reply via alias/);
    // Same-instance labeled peek MUST preserve local `--allow-screen` opt-in when transcript is missing!
    assert.throws(
      () =>
        peekPeer(localAliasRex, registry, {
          target: "block:local-peer-via-alias",
          env,
        }),
      /Pass --allow-screen/,
    );

    // A labeled remote server listing a block owned by a DIFFERENT host_id MUST refuse delivery
    // with ZERO `submitText` calls!
    remoteRex.blocks.push({
      block_id: "block:foreign-host-block",
      window_id: "window:remote-1",
      creator_name: "com.superlogical.terminal",
      host_id: "host-other-machine",
    });
    remoteRex.processes.set("block:foreign-host-block", {
      foreground: { pid: 9099, name: "claude", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:foreign-host-block", [
      { owner: { pid: 9099, name: "claude" }, id: "root", state: "idle", msg: "ready" },
    ]);
    remoteRex.screens.set("block:foreign-host-block", "❯ ");
    let foreignSubmits = 0;
    remoteRex.onSubmit = () => {
      foreignSubmits++;
    };
    const foreignAsk = await askPeer(remoteRex, registry, {
      target: "block:foreign-host-block",
      prompt: "Must not send across mismatched host_id",
      cwdFilter: "/srv/remote/project",
      env,
    });
    assert.equal(foreignAsk.status, "failed");
    assert.match(foreignAsk.error ?? "", /foreign Rex host/);
    assert.equal(foreignSubmits, 0, "mismatched host_id block must receive zero submitText calls");
    // Peeking the same mismatched-host block MUST also refuse with ZERO captureBlock calls!
    let foreignCaptures = 0;
    remoteRex.onCaptureBlock = (bid) => {
      if (bid === "block:foreign-host-block") foreignCaptures++;
    };
    assert.throws(
      () =>
        peekPeer(remoteRex, registry, {
          target: "block:foreign-host-block",
          cwdFilter: "/srv/remote/project",
          env,
        }),
      /foreign Rex host/,
    );
    assert.equal(foreignCaptures, 0, "peeking mismatched host_id block must make zero captureBlock calls");
    remoteRex.onCaptureBlock = undefined;
    remoteRex.blocks.pop();

    attachClaudePane(remoteRex, {
      blockId: "block:remote-claude",
      windowId: "window:remote-1",
      pid: 9001,
      cwd: "/srv/remote/project",
      screen: "--- END PEER QUESTION ---\nPrevious turn only\n❯ ",
    });
    attachClaudePane(remoteRex, {
      blockId: "block:remote-other",
      windowId: "window:remote-1",
      pid: 9002,
      cwd: "/srv/other-project",
      screen: "Other project output\n❯ ",
    });

    // Without allowCrossRepo or cwdFilter, remote panes are excluded (no silent cross-repo escalation).
    assert.equal(discoverAgents(remoteRex, registry, { env }).agents.length, 0);
    // With explicit remote cwdFilter, only panes inside that directory are returned.
    const scopedRemote = discoverAgents(remoteRex, registry, {
      cwdFilter: "/srv/remote/project",
      env,
    });
    assert.deepEqual(
      scopedRemote.agents.map((a) => a.blockId),
      ["block:remote-claude"],
    );

    localRex.hostsResponse = {
      home: { label: "local", this_machine: true, reached: true },
      hosts: [
        { label: "mac-mini", endpoint: "10.0.0.5:7421", reached: true },
        { label: "offline-box", endpoint: "10.0.0.9:7421", reached: false },
      ],
    };
    localRex.remoteClients.set("mac-mini", remoteRex);
    localRex.remoteClients.set("offline-box", () => {
      throw new Error("dial failed with sk-ant-api03-secretsecretsecretsecret12345");
    });

    const multi = discoverAgentsAcrossHosts(localRex, registry, { allowCrossRepo: true, env });
    assert.equal(multi.hostResults.length, 2);
    assert.equal(multi.hostErrors.length, 1);
    assert.equal(multi.hostErrors[0]?.host, "offline-box");
    assert.ok(!multi.hostErrors[0]?.error.includes("sk-ant-api03"));

    // Verify BOTH `no such block` (confirmed missing -> release) and `remote host not found` (transient -> retain)
    // through the REAL CliRexClient carrying `--server worker` in its argv!
    const fakeErrRexBin = join(tmp, "fake-err-rex");
    writeFileSync(
      fakeErrRexBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("whoami")) {
  console.log(JSON.stringify({ instance_id: "inst-worker", host_id: "host-worker", rex_version: "1.0.2" }));
  process.exit(0);
}
if (args.includes("process")) {
  const mode = process.env.FAKE_ERR_MODE || "missing";
  process.stderr.write(mode === "missing" ? "Error: no such block\\n" : "Error: remote host not found\\n");
  process.exit(1);
}
console.log("{}");
`,
      "utf8",
    );
    chmodSync(fakeErrRexBin, 0o755);

    const leaseErrMissing = await createPreSpawnLease(
      {
        hostId: "host-worker",
        serverInstanceId: "inst-worker",
        sessionId: "session:w1",
        harness: "claude",
        cwd: "/srv/w",
        ownerBlockId: "block:caller-A",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      leaseErrMissing.leaseId,
      { status: "active", blockId: "block:w-missing", spawnedPid: 8001 },
      env,
    );
    await setPaneAlias(
      {
        alias: "@w-missing",
        blockId: "block:w-missing",
        serverInstanceId: "inst-worker",
        hostId: "host-worker",
        server: "worker",
      },
      env,
    );
    const cliWorkerTransient = new CliRexClient({
      binaryPath: fakeErrRexBin,
      server: "worker",
      env: { ...env, FAKE_ERR_MODE: "host" },
    });
    const hostErrClose = await closeLeasedPanes(cliWorkerTransient, {
      blockIds: ["@w-missing"],
      env: { ...env, FAKE_ERR_MODE: "host" },
    });
    assert.match(hostErrClose.skipped[0]?.reason ?? "", /retained/);
    assert.equal(listActiveLeases({ blockId: "block:w-missing" }, env).length, 1);
    assert.equal(listPaneAliases({ blockId: "block:w-missing" }, env).length, 1);

    const cliWorkerMissing = new CliRexClient({
      binaryPath: fakeErrRexBin,
      server: "worker",
      env: { ...env, FAKE_ERR_MODE: "missing" },
    });
    const missingClose = await closeLeasedPanes(cliWorkerMissing, {
      blockIds: ["@w-missing"],
      env: { ...env, FAKE_ERR_MODE: "missing" },
    });
    assert.match(missingClose.skipped[0]?.reason ?? "", /Already closed/);
    assert.equal(listActiveLeases({ blockId: "block:w-missing" }, env).length, 0);
    assert.equal(listPaneAliases({ blockId: "block:w-missing" }, env).length, 0);

    // 3. Echoing the current envelope + terminal prompt/footer + OSC working->done WITHOUT the standalone
    //    reply sentinel MUST stay `running` (never complete with terminal chrome)!
    remoteRex.onSubmit = (blockId, text) => {
      remoteRex.statuses.set(blockId, [
        { owner: { pid: 9001, name: "claude" }, id: "root", state: "working", msg: "thinking" },
      ]);
      setTimeout(() => {
        remoteRex.screens.set(blockId, `${text}\n❯ \ncontext: 84% remaining`);
        remoteRex.statuses.set(blockId, [
          { owner: { pid: 9001, name: "claude" }, id: "root", state: "done", msg: "done" },
        ]);
      }, 450);
    };
    const unchangedOutcome = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "New question",
      cwdFilter: "/srv/remote/project",
      waitReplyMs: 2200,
      env,
    });
    assert.equal(unchangedOutcome.status, "running");
    assert.equal(unchangedOutcome.replyMarkdown, undefined);

    // 3b. Truncated remote reply (where a >262KB answer pushes `--- END PEER QUESTION ---` past the
    //     capture cutoff while the EOF sentinel survives) MUST fail rather than returning a truncated
    //     answer as `completed` (preserving ephemeral panes for inspection)!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\nFIRST_LINE_LOST\n${"x".repeat(270_000)}\n${buildReplySentinel(reqId)}\n❯ `,
      );
    };
    const truncatedOutcome = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Generate huge output",
      cwdFilter: "/srv/remote/project",
      waitReplyMs: 4000,
      env,
    });
    assert.equal(truncatedOutcome.status, "failed");
    assert.match(truncatedOutcome.error ?? "", /truncated before the screen capture boundary/);

    // 3c. Long question pushing the header out of capture while BOTH the request-specific closing marker
    //     and EOF sentinel remain visible MUST still complete with the exact answer!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `...long question tail...\n${buildQuestionEndMarker(reqId)}\nComplete answer after long prompt.\n${buildReplySentinel(reqId)}\n❯ `,
      );
    };
    const headerScrolledOutcome = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Long prompt",
      cwdFilter: "/srv/remote/project",
      waitReplyMs: 4000,
      env,
    });
    assert.equal(headerScrolledOutcome.status, "completed");
    assert.equal(headerScrolledOutcome.replyMarkdown, "Complete answer after long prompt.");

    // 3c-2. Remote reply quoting the request header (`[REX-AGENTS PEER REQUEST | request_id=...]`)
    //       MUST still complete with the exact quoted answer when both boundary markers are visible!
    let quotedHeaderReqId = "";
    remoteRex.onSubmit = (blockId, text) => {
      quotedHeaderReqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\nThe received header was [REX-AGENTS PEER REQUEST | request_id=${quotedHeaderReqId}].\n${buildReplySentinel(quotedHeaderReqId)}\n❯ `,
      );
    };
    const quotedHeaderAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Echo the header you received",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    const quotedHeaderWaited = await waitForPeerRequest(remoteRex, registry, quotedHeaderAsk.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(quotedHeaderWaited.status, "completed");
    assert.equal(
      quotedHeaderWaited.replyMarkdown,
      `The received header was [REX-AGENTS PEER REQUEST | request_id=${quotedHeaderReqId}].`,
    );

    // 3d. Overlapping remote waiters where one observes complete boundaries and another observes
    //     a truncated capture MUST BOTH return the winning `completed` reply!
    remoteRex.onSubmit = () => {
      remoteRex.screens.set("block:remote-claude", "working...");
    };
    const remoteRaceAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Remote race test",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    let captureCount = 0;
    const origCapture = remoteRex.captureBlock.bind(remoteRex);
    remoteRex.captureBlock = (bid, cOpts) => {
      if (bid === "block:remote-claude") {
        captureCount++;
        // First capture sees complete markers + answer; later captures see truncated sentinel-only screen.
        if (captureCount <= 1) {
          return `${buildQuestionEndMarker(remoteRaceAsk.requestId)}\nWinning remote answer\n${buildReplySentinel(remoteRaceAsk.requestId)}\n❯ `;
        }
        return `truncated suffix\n${buildReplySentinel(remoteRaceAsk.requestId)}\n❯ `;
      }
      return origCapture(bid, cOpts);
    };
    const [rWait1, rWait2] = await Promise.all([
      waitForPeerRequest(remoteRex, registry, remoteRaceAsk.requestId, { waitMs: 4000, env }),
      waitForPeerRequest(remoteRex, registry, remoteRaceAsk.requestId, { waitMs: 4000, env }),
    ]);
    remoteRex.captureBlock = origCapture;
    assert.equal(rWait1.status, "completed");
    assert.equal(rWait1.replyMarkdown, "Winning remote answer");
    assert.equal(rWait2.status, "completed");
    assert.equal(rWait2.replyMarkdown, "Winning remote answer");
    assert.equal(getPeerRequestResult(remoteRaceAsk.requestId, { env }).replyMarkdown, "Winning remote answer");

    // 3e. Transient post-delivery `captureBlock` failure MUST retry cleanly with exactly ONE submission!
    remoteRex.screens.set("block:remote-claude", "❯ ");
    let transientSubmits = 0;
    let postSubmitCaptures = 0;
    let transientReqId = "";
    remoteRex.onSubmit = (_bid, text) => {
      transientSubmits++;
      transientReqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
    };
    remoteRex.captureBlock = (bid, cOpts) => {
      if (bid === "block:remote-claude" && transientReqId) {
        postSubmitCaptures++;
        if (postSubmitCaptures === 1) {
          throw new Error("ECONNRESET capture socket dropped");
        }
        return `${buildQuestionEndMarker(transientReqId)}\nRecovered after capture glitch\n${buildReplySentinel(transientReqId)}\n❯ `;
      }
      return origCapture(bid, cOpts);
    };
    const recoveredAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Recover from capture reset",
      cwdFilter: "/srv/remote/project",
      waitReplyMs: 5000,
      env,
    });
    remoteRex.captureBlock = origCapture;
    assert.equal(transientSubmits, 1, "capture recovery must not resubmit prompt");
    assert.equal(recoveredAsk.status, "completed");
    assert.equal(recoveredAsk.replyMarkdown, "Recovered after capture glitch");

    // 3f. Remote `noWait` ask MUST make only the single readiness capture (no redundant 16KB pre-send capture)!
    let noWaitCaptures = 0;
    let noWaitSubmits = 0;
    remoteRex.onSubmit = () => {
      noWaitSubmits++;
    };
    remoteRex.captureBlock = (bid, cOpts) => {
      if (bid === "block:remote-claude") {
        noWaitCaptures++;
        if (noWaitCaptures > 1) {
          throw new Error("unexpected second capture before submit");
        }
        return "❯ ";
      }
      return origCapture(bid, cOpts);
    };
    const singleCaptureNoWait = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "No redundant pre-send capture",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.captureBlock = origCapture;
    assert.equal(singleCaptureNoWait.status, "delivered");
    assert.equal(noWaitCaptures, 1, "ready remote noWait ask should capture once for readiness only");
    assert.equal(noWaitSubmits, 1);

    // 3g. If a remote `noWait` worker fails with OSC `error` BEFORE the first `waitForPeerRequest`
    // poll (so `sawWorkingTransition` is never observed), `wait` and `get_result` MUST both report `failed`!
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "error", msg: "upstream rate limit" },
    ]);
    const preWaitFailed = await waitForPeerRequest(remoteRex, registry, singleCaptureNoWait.requestId, {
      waitMs: 3000,
      env,
    });
    assert.equal(preWaitFailed.status, "failed");
    assert.match(preWaitFailed.error ?? "", /upstream rate limit/);
    const storedPreWaitFailed = getPeerRequestResult(singleCaptureNoWait.requestId, { env });
    assert.equal(storedPreWaitFailed.status, "failed");
    assert.match(storedPreWaitFailed.error ?? "", /upstream rate limit/);
    // Restore resting state for subsequent checks.
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);

    // 3h. Transient `getBlockProcess` socket reset during wait MUST keep the delivered request resumable
    // so a subsequent wait recovers the completed reply with a single original submission!
    let transientReadSubmits = 0;
    remoteRex.onSubmit = (blockId, text) => {
      transientReadSubmits++;
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nRecovered after transient socket drop.\n${buildReplySentinel(reqId)}\n❯ `,
      );
    };
    const dropReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Survive transient process-read drop",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    assert.equal(dropReq.status, "delivered");
    remoteRex.onGetBlockProcess = () => {
      throw new Error("read unix /tmp/rex.sock: connection reset by peer (ECONNRESET)");
    };
    const firstDropWait = await waitForPeerRequest(remoteRex, registry, dropReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(firstDropWait.status, "running");
    assert.ok(firstDropWait.resumeCommand);
    remoteRex.onGetBlockProcess = undefined;
    const recoveredDropWait = await waitForPeerRequest(remoteRex, registry, dropReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(recoveredDropWait.status, "completed");
    assert.equal(recoveredDropWait.replyMarkdown, "Recovered after transient socket drop.");
    assert.equal(transientReadSubmits, 1, "must recover with a single original submission");

    // 3i. Two-turn precedence: if request A already completed on screen and later turn B triggers a
    // pane-wide OSC `error` before anyone waits on A, `wait(A)` and `get_result(A)` MUST return A's answer!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nTurn A exact answer.\n${buildReplySentinel(reqId)}\n[Turn B started and failed]\n❯ `,
      );
    };
    const turnAReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Turn A question",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    assert.equal(turnAReq.status, "delivered");
    // Later turn B fails with pane-wide OSC error before anyone waits on A.
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "error", msg: "turn B API error" },
    ]);
    const turnAWait = await waitForPeerRequest(remoteRex, registry, turnAReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(turnAWait.status, "completed");
    assert.equal(turnAWait.replyMarkdown, "Turn A exact answer.");
    const turnAStored = getPeerRequestResult(turnAReq.requestId, { env });
    assert.equal(turnAStored.status, "completed");
    assert.equal(turnAStored.replyMarkdown, "Turn A exact answer.");
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);

    // 3j. Two-turn `blocked` precedence: if request A2 already completed on screen and later turn B
    // enters an approval prompt, `wait(A2)` and `get_result(A2)` MUST return A2's answer; when no
    // completed reply exists, the approval prompt MUST still surface as `blocked`!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nTurn A2 answer before B blocked.\n${buildReplySentinel(reqId)}\n[Turn B waiting approval]\n❯ `,
      );
    };
    const turnA2Req = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Turn A2 question",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "blocked", kind: "approval", msg: "Approve turn B tool" },
    ]);
    const turnA2Wait = await waitForPeerRequest(remoteRex, registry, turnA2Req.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(turnA2Wait.status, "completed");
    assert.equal(turnA2Wait.replyMarkdown, "Turn A2 answer before B blocked.");
    const turnA2Stored = getPeerRequestResult(turnA2Req.requestId, { env });
    assert.equal(turnA2Stored.status, "completed");
    assert.equal(turnA2Stored.replyMarkdown, "Turn A2 answer before B blocked.");
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);

    // Without a completed reply sentinel on screen, an approval prompt MUST still surface as `blocked`!
    remoteRex.onSubmit = (blockId, text) => {
      remoteRex.screens.set(blockId, `${text}\nApprove tool execution? [y/n]`);
    };
    const blockedNoReplyReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Needs approval before reply",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "blocked", kind: "approval", msg: "Approve A3 tool call" },
    ]);
    const blockedNoReplyWait = await waitForPeerRequest(remoteRex, registry, blockedNoReplyReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(blockedNoReplyWait.status, "blocked");
    assert.match(blockedNoReplyWait.error ?? "", /Approve A3 tool call/);
    const blockedNoReplyStored = getPeerRequestResult(blockedNoReplyReq.requestId, { env });
    assert.equal(blockedNoReplyStored.status, "blocked");
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);
    remoteRex.screens.set("block:remote-claude", "❯ ");

    // 3j-2. Two-turn `working` precedence: while later turn B stays `working` throughout, `wait(A)`
    // MUST still recover A's marked answer from the screen instead of returning `running`!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nTurn A answer while B working.\n${buildReplySentinel(reqId)}\n[Turn B actively working]\n`,
      );
    };
    const turnAWhileBWorkingReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Turn A before B starts working",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "working", msg: "Turn B running" },
      { id: "child-b", owner: { pid: 9001, name: "claude" }, state: "working", title: "Turn B subtask" },
    ]);
    const turnAWhileBWorkingWait = await waitForPeerRequest(
      remoteRex,
      registry,
      turnAWhileBWorkingReq.requestId,
      { waitMs: 4000, env },
    );
    assert.equal(turnAWhileBWorkingWait.status, "completed");
    assert.equal(turnAWhileBWorkingWait.replyMarkdown, "Turn A answer while B working.");
    assert.equal(getPeerRequestResult(turnAWhileBWorkingReq.requestId, { env }).status, "completed");
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);
    remoteRex.screens.set("block:remote-claude", "❯ ");

    // 3k. Confirmed remote process exit (`last_exit: 1`, no foreground, empty OSC records) in a
    // retained pane: (1) recovers a complete reply if markers are visible, (2) records `failed` if
    // markers are absent, and (3) stays resumable across a transient capture error!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nExact reply before exit.\n${buildReplySentinel(reqId)}\n`,
      );
    };
    const exitWithReplyReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Answer then exit",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.processes.set("block:remote-claude", { last_exit: 1 });
    remoteRex.statuses.set("block:remote-claude", []);
    // First simulate transient capture failure on exited pane -> MUST stay resumable (`running`)!
    remoteRex.captureBlock = () => {
      throw new Error("socket ECONNRESET during final capture");
    };
    const exitTransientWait = await waitForPeerRequest(remoteRex, registry, exitWithReplyReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(exitTransientWait.status, "running");
    remoteRex.captureBlock = origCapture;
    // Now restore capture -> MUST recover complete reply!
    const exitRecoveredWait = await waitForPeerRequest(remoteRex, registry, exitWithReplyReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(exitRecoveredWait.status, "completed");
    assert.equal(exitRecoveredWait.replyMarkdown, "Exact reply before exit.");
    assert.equal(getPeerRequestResult(exitWithReplyReq.requestId, { env }).status, "completed");

    // Restore running pane, deliver another noWait, then exit with NO reply markers -> MUST fail!
    remoteRex.processes.set("block:remote-claude", {
      foreground: { pid: 9001, name: "claude", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);
    remoteRex.screens.set("block:remote-claude", "❯ ");
    remoteRex.onSubmit = (blockId, text) => {
      remoteRex.screens.set(blockId, `${text}\nFatal crash without reply\n`);
    };
    const exitNoReplyReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Crash before answering",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.processes.set("block:remote-claude", { last_exit: 1 });
    remoteRex.statuses.set("block:remote-claude", []);
    const exitFailedWait = await waitForPeerRequest(remoteRex, registry, exitNoReplyReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(exitFailedWait.status, "failed");
    assert.match(exitFailedWait.error ?? "", /exited with status 1/);
    assert.equal(getPeerRequestResult(exitNoReplyReq.requestId, { env }).status, "failed");

    // Restore running remote pane for subsequent checks.
    remoteRex.processes.set("block:remote-claude", {
      foreground: { pid: 9001, name: "claude", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);
    remoteRex.screens.set("block:remote-claude", "❯ ");

    // 3l. `last_exit: 1` with no foreground and empty OSC records MUST NOT declare exit while `proc.child`
    // is still present; request stays resumable and recovers its reply once complete!
    let childPresentEnvelope = "";
    remoteRex.onSubmit = (_blockId, text) => {
      childPresentEnvelope = text;
    };
    const childAliveReq = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Still running under proc.child",
      cwdFilter: "/srv/remote/project",
      noWait: true,
      env,
    });
    remoteRex.screens.set("block:remote-claude", `${childPresentEnvelope}\nWorking...`);
    remoteRex.processes.set("block:remote-claude", {
      last_exit: 1,
      child: { pid: 9001, name: "claude", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:remote-claude", []);
    const childStillAliveWait = await waitForPeerRequest(remoteRex, registry, childAliveReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(childStillAliveWait.status, "running", "proc.child presence must prevent premature exit failure");
    // Now worker finishes and exits with complete reply on screen!
    remoteRex.screens.set(
      "block:remote-claude",
      `${childPresentEnvelope}\n\nCompleted after child finished.\n${buildReplySentinel(childAliveReq.requestId)}\n`,
    );
    remoteRex.processes.set("block:remote-claude", { last_exit: 0 });
    const childDoneWait = await waitForPeerRequest(remoteRex, registry, childAliveReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(childDoneWait.status, "completed");
    assert.equal(childDoneWait.replyMarkdown, "Completed after child finished.");
    // Restore running remote pane for subsequent checks.
    remoteRex.processes.set("block:remote-claude", {
      foreground: { pid: 9001, name: "claude", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:remote-claude", [
      { owner: { pid: 9001, name: "claude" }, state: "idle", msg: "ready" },
    ]);

    // 3m. Local exited pane: (1) exit 0 with no drop file recovers finalized transcript answer,
    // (2) exit 1 with partial (no-sentinel) drop file ignores partial file and recovers full transcript answer,
    // (3) exit 1 with partial (no-sentinel) drop file and no transcript answer fails cleanly!
    const localTxPath = join(tmp, "local-exit-transcript.jsonl");
    writeFileSync(localTxPath, "", "utf8");
    const localExitAdapter: HarnessAdapter = {
      id: "claude",
      displayName: "Claude Code",
      aliases: [],
      testedVersions: "test",
      capabilities: {
        interactiveTui: true,
        headlessExec: false,
        structuredTranscript: "jsonl",
        osc7501Support: "native",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: true,
        enforcesSubagentFlags: false,
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      resolveBinary: () => ({ executable: "/usr/local/bin/claude", prefixArgs: [], source: "path" }),
      detectProcess: (snap) =>
        snap.process.foreground?.name === "claude"
          ? { adapterId: "claude", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "claude",
        status: "ready",
        confidence: "exact",
        path: localTxPath,
        evidence: "test",
      }),
      readTranscript: (_ref, rOpts) => {
        const lines = readFileSync(localTxPath, "utf8").split("\n").filter(Boolean);
        let matched = false;
        let reply: string | undefined;
        for (const l of lines) {
          const obj = JSON.parse(l) as { requestId: string; reply: string };
          if (rOpts?.requestId && obj.requestId === rOpts.requestId) {
            matched = true;
            reply = obj.reply;
          }
        }
        return {
          turns: [],
          isIdle: true,
          hasPendingSubagents: false,
          matchedRequestTurnSeen: matched,
          matchedReplyMarkdown: reply,
          cursor: {},
        };
      },
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: ["/usr/local/bin/claude"],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    };
    const localExitReg = new AdapterRegistry([localExitAdapter], { loadUserDeclarative: false });
    attachClaudePane(localRex, {
      blockId: "block:local-exit",
      windowId: "window:peer",
      pid: process.pid,
      cwd,
      screen: "❯ ",
    });

    // Case 1: exit 0, no drop file, finalized transcript reply.
    const exitTxOnlyReq = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Answer in transcript then exit 0",
      noWait: true,
      env,
    });
    writeFileSync(
      localTxPath,
      `${JSON.stringify({ requestId: exitTxOnlyReq.requestId, reply: "Exact transcript answer on exit 0" })}\n`,
      "utf8",
    );
    localRex.processes.set("block:local-exit", { last_exit: 0 });
    localRex.statuses.set("block:local-exit", []);
    const exitTxOnlyWait = await waitForPeerRequest(localRex, localExitReg, exitTxOnlyReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(exitTxOnlyWait.status, "completed");
    assert.equal(exitTxOnlyWait.fidelity, "structured_transcript");
    assert.equal(exitTxOnlyWait.replyMarkdown, "Exact transcript answer on exit 0");
    assert.equal(getPeerRequestResult(exitTxOnlyReq.requestId, { env }).status, "completed");

    // Case 2: exit 1, interrupted partial drop file (no EOF sentinel) + full transcript reply.
    localRex.processes.set("block:local-exit", { foreground: { pid: process.pid, name: "claude", cwd } });
    localRex.statuses.set("block:local-exit", [{ owner: { pid: process.pid, name: "claude" }, state: "idle" }]);
    const exitPartialDropReq = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Interrupted drop file but full transcript",
      noWait: true,
      env,
    });
    writeFileSync(join(stateDir, "replies", `${exitPartialDropReq.requestId}.md`), "TRUNCATED PARTIAL WRITE", "utf8");
    writeFileSync(
      localTxPath,
      `${JSON.stringify({ requestId: exitPartialDropReq.requestId, reply: "Full transcript answer beating partial drop" })}\n`,
      "utf8",
    );
    localRex.processes.set("block:local-exit", { last_exit: 1 });
    localRex.statuses.set("block:local-exit", []);
    const exitPartialDropWait = await waitForPeerRequest(localRex, localExitReg, exitPartialDropReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(exitPartialDropWait.status, "completed");
    assert.equal(exitPartialDropWait.fidelity, "structured_transcript");
    assert.equal(exitPartialDropWait.replyMarkdown, "Full transcript answer beating partial drop");

    // Case 3: exit 1, partial drop file (no EOF sentinel), NO transcript match -> MUST fail!
    localRex.processes.set("block:local-exit", { foreground: { pid: process.pid, name: "claude", cwd } });
    localRex.statuses.set("block:local-exit", [{ owner: { pid: process.pid, name: "claude" }, state: "idle" }]);
    const exitPartialOnlyReq = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Crash mid-file without transcript",
      noWait: true,
      env,
    });
    writeFileSync(join(stateDir, "replies", `${exitPartialOnlyReq.requestId}.md`), "TRUNCATED ONLY", "utf8");
    localRex.processes.set("block:local-exit", { last_exit: 1 });
    localRex.statuses.set("block:local-exit", []);
    const exitPartialOnlyWait = await waitForPeerRequest(localRex, localExitReg, exitPartialOnlyReq.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(exitPartialOnlyWait.status, "failed");
    assert.match(exitPartialOnlyWait.error ?? "", /exited with status 1/);

    // Case 4 (missing-pane recovery + standalone final-line EOF sentinel):
    // A reply file that mentions the sentinel inline, continues with more text, and ends with
    // the standalone sentinel line preserves the ENTIRE answer when the pane closes before wait!
    localRex.processes.set("block:local-exit", { foreground: { pid: process.pid, name: "claude", cwd } });
    localRex.statuses.set("block:local-exit", [{ owner: { pid: process.pid, name: "claude" }, state: "idle" }]);
    const closedAfterDropReq = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Write reply file quoting sentinel inline then close pane",
      noWait: true,
      env,
    });
    const inlineSentinel = buildReplySentinel(closedAfterDropReq.requestId);
    writeFileSync(
      join(stateDir, "replies", `${closedAfterDropReq.requestId}.md`),
      `Inline mention: ${inlineSentinel} inside text.\nFull trailing paragraph preserved.\n${inlineSentinel}\n`,
      "utf8",
    );
    localRex.onGetBlockProcess = (bid) => {
      if (bid === "block:local-exit") {
        throw new Error("no such block: block:local-exit");
      }
      return localRex.processes.get(bid) ?? {};
    };
    const closedDropWait = await waitForPeerRequest(localRex, localExitReg, closedAfterDropReq.requestId, {
      waitMs: 4000,
      env,
    });
    localRex.onGetBlockProcess = undefined;
    assert.equal(closedDropWait.status, "completed");
    assert.equal(closedDropWait.fidelity, "file_drop");
    assert.equal(
      closedDropWait.replyMarkdown,
      `Inline mention: ${inlineSentinel} inside text.\nFull trailing paragraph preserved.`,
    );
    assert.equal(getPeerRequestResult(closedAfterDropReq.requestId, { env }).status, "completed");

    // Case 4b (incomplete inline-only mention falls through to finalized transcript on closed pane):
    localRex.processes.set("block:local-exit", { foreground: { pid: process.pid, name: "claude", cwd } });
    localRex.statuses.set("block:local-exit", [{ owner: { pid: process.pid, name: "claude" }, state: "idle" }]);
    const inlineOnlyReq = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Incomplete drop file with only inline mention",
      noWait: true,
      env,
    });
    writeFileSync(
      join(stateDir, "replies", `${inlineOnlyReq.requestId}.md`),
      `Incomplete write mentioning ${buildReplySentinel(inlineOnlyReq.requestId)} mid-line without final sentinel`,
      "utf8",
    );
    writeFileSync(
      localTxPath,
      `${JSON.stringify({ requestId: inlineOnlyReq.requestId, reply: "Complete transcript fallback answer" })}\n`,
      "utf8",
    );
    localRex.onGetBlockProcess = (bid) => {
      if (bid === "block:local-exit") {
        throw new Error("no such block: block:local-exit");
      }
      return localRex.processes.get(bid) ?? {};
    };
    const inlineOnlyWait = await waitForPeerRequest(localRex, localExitReg, inlineOnlyReq.requestId, {
      waitMs: 4000,
      env,
    });
    localRex.onGetBlockProcess = undefined;
    assert.equal(inlineOnlyWait.status, "completed");
    assert.equal(inlineOnlyWait.fidelity, "structured_transcript");
    assert.equal(inlineOnlyWait.replyMarkdown, "Complete transcript fallback answer");

    // Case 4c (pre-delivery timeout stays terminal across repeated waits and omits resumeCommand):
    localRex.processes.set("block:local-exit", { foreground: { pid: process.pid, name: "claude", cwd } });
    localRex.statuses.set("block:local-exit", [{ owner: { pid: process.pid, name: "claude" }, state: "working" }]);
    const preDeliveryTimeout = await askPeer(localRex, localExitReg, {
      target: "block:local-exit",
      prompt: "Never delivered because busy",
      waitIdleMs: 120,
      env,
    });
    assert.equal(preDeliveryTimeout.status, "timed_out");
    assert.equal(preDeliveryTimeout.resumeCommand, undefined);
    assert.match(preDeliveryTimeout.error ?? "", /not delivered.*fresh ask/i);
    const storedPreTimeout = getPeerRequestResult(preDeliveryTimeout.requestId, { env });
    assert.equal(storedPreTimeout.status, "timed_out");
    assert.equal(storedPreTimeout.resumeCommand, undefined);
    const waitAfterPreTimeout1 = await waitForPeerRequest(
      localRex,
      localExitReg,
      preDeliveryTimeout.requestId,
      { waitMs: 500, env },
    );
    const waitAfterPreTimeout2 = await waitForPeerRequest(
      localRex,
      localExitReg,
      preDeliveryTimeout.requestId,
      { waitMs: 500, env },
    );
    assert.equal(waitAfterPreTimeout1.status, "timed_out");
    assert.equal(waitAfterPreTimeout1.resumeCommand, undefined);
    assert.equal(waitAfterPreTimeout2.status, "timed_out");
    assert.equal(waitAfterPreTimeout2.resumeCommand, undefined);
    assert.equal(getPeerRequestResult(preDeliveryTimeout.requestId, { env }).status, "timed_out");

    // CLI `wait` for a pre-delivery `timed_out` request MUST exit non-zero alongside JSON status="timed_out"!
    const cliWaitTimedOut = spawnSync(
      process.execPath,
      [cliEntry, "wait", preDeliveryTimeout.requestId, "--json"],
      { env: { ...env, REX_CLI_PATH: fakeRexBin }, encoding: "utf8" },
    );
    assert.equal(cliWaitTimedOut.status, 1);
    const cliWaitTimedOutJson = JSON.parse(cliWaitTimedOut.stdout) as { status: string; resumeCommand?: string };
    assert.equal(cliWaitTimedOutJson.status, "timed_out");
    assert.equal(cliWaitTimedOutJson.resumeCommand, undefined);

    // Case 5 (real built-in Codex adapter): request A gets final_answer + task_complete, then turn B
    // starts (task_started + user message, leaving txState.isIdle=false) and exits / closes pane.
    // Both `wait(A)` and `get_result(A)` MUST recover A's finalized transcript answer!
    const codexRolloutPath = join(tmp, "rollout-2026-12-18T11-00-00-019b0000-0000-7000-8000-000000000001.jsonl");
    writeFileSync(codexRolloutPath, "", "utf8");
    const codexLocalAdapter: HarnessAdapter = {
      ...codexAdapter,
      detectProcess: (snap) =>
        snap.process.foreground?.name === "codex"
          ? { adapterId: "codex", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "codex",
        status: "ready",
        confidence: "exact",
        path: codexRolloutPath,
        evidence: "test",
      }),
    };
    const codexLocalReg = new AdapterRegistry([codexLocalAdapter], { loadUserDeclarative: false });
    localRex.blocks.push({
      block_id: "block:local-codex",
      window_id: "window:peer",
      creator_name: "com.superlogical.terminal",
      host_id: localRex.who.host_id,
    });
    localRex.processes.set("block:local-codex", { foreground: { pid: process.pid, name: "codex", cwd } });
    localRex.statuses.set("block:local-codex", [{ owner: { pid: process.pid, name: "codex" }, state: "idle" }]);
    localRex.screens.set("block:local-codex", "› ");
    const codexReqA = await askPeer(localRex, codexLocalReg, {
      target: "block:local-codex",
      prompt: "Codex Turn A question",
      noWait: true,
      env,
    });
    writeFileSync(
      codexRolloutPath,
      [
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: `request_id=${codexReqA.requestId}\nCodex Turn A question` }] },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Codex Turn A finalized answer" }] },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
        // Later Turn B starts and leaves transcript non-idle before worker exits!
        JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Unrelated Turn B prompt" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    localRex.processes.set("block:local-codex", { last_exit: 1 });
    localRex.statuses.set("block:local-codex", []);
    const codexWaitA = await waitForPeerRequest(localRex, codexLocalReg, codexReqA.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(codexWaitA.status, "completed");
    assert.equal(codexWaitA.fidelity, "structured_transcript");
    assert.equal(codexWaitA.replyMarkdown, "Codex Turn A finalized answer");
    const codexStoredA = getPeerRequestResult(codexReqA.requestId, { env });
    assert.equal(codexStoredA.status, "completed");
    assert.equal(codexStoredA.replyMarkdown, "Codex Turn A finalized answer");

    // Case 6 (real built-in Pi adapter): request A gets a final `stop` answer, then turn B's
    // user message is appended before the worker exits (`isIdle: false`). Both `wait(A)` and
    // `get_result(A)` MUST recover A's finalized answer!
    const piSessionPath = join(tmp, "pi-two-turn-session.jsonl");
    writeFileSync(piSessionPath, "", "utf8");
    const piLocalAdapter: HarnessAdapter = {
      ...piAdapter,
      detectProcess: (snap) =>
        snap.process.foreground?.name === "pi"
          ? { adapterId: "pi", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "pi",
        status: "ready",
        confidence: "exact",
        path: piSessionPath,
        evidence: "test",
      }),
    };
    const piLocalReg = new AdapterRegistry([piLocalAdapter], { loadUserDeclarative: false });
    localRex.blocks.push({
      block_id: "block:local-pi",
      window_id: "window:peer",
      creator_name: "com.superlogical.terminal",
      host_id: localRex.who.host_id,
    });
    localRex.processes.set("block:local-pi", { foreground: { pid: process.pid, name: "pi", cwd } });
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    localRex.screens.set("block:local-pi", "──────────\n\n──────────\nfixture");
    const piReqA = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Pi Turn A question",
      noWait: true,
      env,
    });
    writeFileSync(
      piSessionPath,
      [
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          message: { role: "user", content: [{ type: "text", text: `request_id=${piReqA.requestId}\nPi Turn A question` }] },
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Pi Turn A finalized answer" }] },
        }),
        JSON.stringify({
          type: "message",
          id: "m3",
          parentId: "m2",
          message: { role: "user", content: [{ type: "text", text: "Unrelated Pi Turn B prompt" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    localRex.processes.set("block:local-pi", { last_exit: 1 });
    localRex.statuses.set("block:local-pi", []);
    const piWaitA = await waitForPeerRequest(localRex, piLocalReg, piReqA.requestId, {
      waitMs: 4000,
      env,
    });
    assert.equal(piWaitA.status, "completed");
    assert.equal(piWaitA.fidelity, "structured_transcript");
    assert.equal(piWaitA.replyMarkdown, "Pi Turn A finalized answer");
    const piStoredA = getPeerRequestResult(piReqA.requestId, { env });
    assert.equal(piStoredA.status, "completed");
    assert.equal(piStoredA.replyMarkdown, "Pi Turn A finalized answer");

    // Case 6b (Pi interrupted stopReason "aborted" and "error"): partial text MUST NOT be accepted
    // as a finalized `completed` answer when followed by Turn B and worker exit!
    for (const badStopReason of ["aborted", "error"] as const) {
      localRex.processes.set("block:local-pi", { foreground: { pid: process.pid, name: "pi", cwd } });
      localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
      const piInterruptedReq = await askPeer(localRex, piLocalReg, {
        target: "block:local-pi",
        prompt: `Pi interrupted ${badStopReason}`,
        noWait: true,
        env,
      });
      writeFileSync(
        piSessionPath,
        [
          JSON.stringify({
            type: "message",
            id: "i1",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: `request_id=${piInterruptedReq.requestId}\nPi interrupted` }] },
          }),
          JSON.stringify({
            type: "message",
            id: "i2",
            parentId: "i1",
            message: { role: "assistant", stopReason: badStopReason, content: [{ type: "text", text: "Partial fragment before interrupt..." }] },
          }),
          JSON.stringify({
            type: "message",
            id: "i3",
            parentId: "i2",
            message: { role: "user", content: [{ type: "text", text: "Later Turn B prompt" }] },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      localRex.processes.set("block:local-pi", { last_exit: 1 });
      localRex.statuses.set("block:local-pi", []);
      const piInterruptedWait = await waitForPeerRequest(localRex, piLocalReg, piInterruptedReq.requestId, {
        waitMs: 4000,
        env,
      });
      assert.equal(
        piInterruptedWait.status,
        "failed",
        `Pi stopReason="${badStopReason}" partial fragment must not be accepted as completed`,
      );
      assert.equal(getPeerRequestResult(piInterruptedReq.requestId, { env }).status, "failed");
    }

    // Case 6c (Envelope-header request matching): follow-up B mentioning A's ID inside its prompt
    // MUST NOT hijack A's result; only B receives B's answer!
    writeFileSync(piSessionPath, "", "utf8");
    localRex.processes.set("block:local-pi", { foreground: { pid: process.pid, name: "pi", cwd } });
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    const piReqMentionedA = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Original request A",
      noWait: true,
      env,
    });
    const piReqFollowupB = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: `What happened to ${piReqMentionedA.requestId}?`,
      noWait: true,
      env,
    });
    writeFileSync(
      piSessionPath,
      [
        JSON.stringify({
          type: "message",
          id: "f1",
          parentId: null,
          message: {
            role: "user",
            content: [{ type: "text", text: `[REX-AGENTS PEER REQUEST | request_id=${piReqMentionedA.requestId}]\nOriginal request A` }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "f2",
          parentId: "f1",
          message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "Aborted partial A" }] },
        }),
        JSON.stringify({
          type: "message",
          id: "f3",
          parentId: "f2",
          message: {
            role: "user",
            content: [{ type: "text", text: `[REX-AGENTS PEER REQUEST | request_id=${piReqFollowupB.requestId}]\nWhat happened to ${piReqMentionedA.requestId}?` }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "f4",
          parentId: "f3",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "B's own answer" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    // Keep Pi ALIVE & idle first -> wait(A) MUST still report `failed` (not stay `running` indefinitely!),
    // and wait(B) MUST return B's own answer!
    const piAliveAbortedA = await waitForPeerRequest(localRex, piLocalReg, piReqMentionedA.requestId, {
      waitMs: 3000,
      env,
    });
    assert.equal(piAliveAbortedA.status, "failed");
    assert.match(piAliveAbortedA.error ?? "", /aborted/);
    assert.equal(getPeerRequestResult(piReqMentionedA.requestId, { env }).status, "failed");

    const piAliveFollowupB = await waitForPeerRequest(localRex, piLocalReg, piReqFollowupB.requestId, {
      waitMs: 3000,
      env,
    });
    assert.equal(piAliveFollowupB.status, "completed");
    assert.equal(piAliveFollowupB.replyMarkdown, "B's own answer");
    assert.equal(getPeerRequestResult(piReqFollowupB.requestId, { env }).replyMarkdown, "B's own answer");

    // Case 6d (Pi in-progress toolUse stays resumable, NOT failed!):
    writeFileSync(piSessionPath, "", "utf8");
    const piToolUseReq = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Run a tool then finish",
      noWait: true,
      env,
    });
    writeFileSync(
      piSessionPath,
      [
        JSON.stringify({
          type: "message",
          id: "t1",
          parentId: null,
          message: {
            role: "user",
            content: [{ type: "text", text: `[REX-AGENTS PEER REQUEST | request_id=${piToolUseReq.requestId}]\nRun a tool then finish` }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "t2",
          parentId: "t1",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Running tool..." }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const piToolRunning = await waitForPeerRequest(localRex, piLocalReg, piToolUseReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(piToolRunning.status, "running", "in-progress toolUse must stay resumable");
    assert.ok(piToolRunning.resumeCommand);
    writeFileSync(
      piSessionPath,
      readFileSync(piSessionPath, "utf8") +
        JSON.stringify({
          type: "message",
          id: "t3",
          parentId: "t2",
          message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Finished after toolUse" }] },
        }) +
        "\n",
      "utf8",
    );
    const piToolDone = await waitForPeerRequest(localRex, piLocalReg, piToolUseReq.requestId, {
      waitMs: 3000,
      env,
    });
    assert.equal(piToolDone.status, "completed");
    assert.equal(piToolDone.replyMarkdown, "Finished after toolUse");

    // Case 6e (Pi aborted A while Turn B is blocked on approval prompt):
    // `wait(A)` and `get_result(A)` MUST report `failed` with A's own aborted reason, NOT B's `blocked`!
    writeFileSync(piSessionPath, "", "utf8");
    localRex.processes.set("block:local-pi", { foreground: { pid: process.pid, name: "pi", cwd } });
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    const piAbortedWhileBBlocked = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Turn A that will abort before B blocks",
      noWait: true,
      env,
    });
    writeFileSync(
      piSessionPath,
      [
        JSON.stringify({
          type: "message",
          id: "ab1",
          parentId: null,
          message: {
            role: "user",
            content: [{ type: "text", text: `[REX-AGENTS PEER REQUEST | request_id=${piAbortedWhileBBlocked.requestId}]\nTurn A` }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "ab2",
          parentId: "ab1",
          message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "Aborted partial" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "blocked", kind: "approval", msg: "Approve Turn B tool" },
    ]);
    const piAbortedBlockedWait = await waitForPeerRequest(
      localRex,
      piLocalReg,
      piAbortedWhileBBlocked.requestId,
      { waitMs: 3000, env },
    );
    assert.equal(piAbortedBlockedWait.status, "failed");
    assert.match(piAbortedBlockedWait.error ?? "", /aborted/);
    assert.equal(getPeerRequestResult(piAbortedWhileBBlocked.requestId, { env }).status, "failed");

    // Case 6f (Resuming after `blocked` -> `working` approval vs stale concurrent waiter):
    // A fresh wait started after `blocked` once the pane resumes `working` transitions to `running`
    // with a resumeCommand, while a stale revision save still preserves `blocked`!
    writeFileSync(piSessionPath, "", "utf8");
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    const unblockReq = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Requires approval then resumes working",
      noWait: true,
      env,
    });
    const staleBeforeBlock = readRequestRecord(unblockReq.requestId, env)!;
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "blocked", kind: "approval", msg: "Approve edit?" },
    ]);
    const blockedFirstWait = await waitForPeerRequest(localRex, piLocalReg, unblockReq.requestId, {
      waitMs: 3000,
      env,
    });
    assert.equal(blockedFirstWait.status, "blocked");
    // A concurrent stale waiter (older revision) MUST NOT overwrite the newer `blocked` status!
    const staleOverwrite = await saveRequestRecordAtomic(
      { ...staleBeforeBlock, status: "running", blockedKind: null, error: undefined },
      env,
      { allowUnblock: true },
    );
    assert.equal(staleOverwrite.status, "blocked", "stale revision must not overwrite newer blocked state");
    // Now simulate root `working` WHILE a child task is STILL `blocked` on approval:
    // wait and get_result MUST preserve `blocked` and the child approval message!
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "working", msg: "Root running" },
      { id: "child-approval", owner: { pid: process.pid, name: "pi" }, state: "blocked", kind: "approval", msg: "Approve child tool?" },
    ]);
    const stillChildBlocked = await waitForPeerRequest(localRex, piLocalReg, unblockReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(stillChildBlocked.status, "blocked");
    assert.match(stillChildBlocked.error ?? "", /Approve child tool\?/);
    assert.equal(getPeerRequestResult(unblockReq.requestId, { env }).status, "blocked");
    // Now user approves the child prompt -> root is working with no blocked child, and the next wait resumes!
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "working", msg: "Resumed after approval" },
    ]);
    const resumedAfterApprovalWait = await waitForPeerRequest(localRex, piLocalReg, unblockReq.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(resumedAfterApprovalWait.status, "running");
    assert.ok(resumedAfterApprovalWait.resumeCommand, "resumed running wait must include resumeCommand");
    assert.equal(resumedAfterApprovalWait.error, undefined);
    const storedResumed = getPeerRequestResult(unblockReq.requestId, { env });
    assert.equal(storedResumed.status, "running");
    assert.ok(storedResumed.resumeCommand);

    // Case 6g (Pre-delivery `blocked` stays terminal — zero submitText calls, never becomes `running`,
    // never offers a resumeCommand, and directs caller to submit a fresh ask!):
    let preDeliveryBlockedSubmits = 0;
    const prevLocalOnSubmit = localRex.onSubmit;
    localRex.onSubmit = () => {
      preDeliveryBlockedSubmits++;
    };
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "blocked", kind: "approval", msg: "Tool blocked mid-turn awaiting approval" },
    ]);
    const preDeliveryBlocked = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Never delivered because pane already blocked",
      env,
    });
    localRex.onSubmit = prevLocalOnSubmit;
    assert.equal(preDeliveryBlockedSubmits, 0);
    assert.equal(preDeliveryBlocked.status, "blocked");
    assert.equal(preDeliveryBlocked.resumeCommand, undefined);
    assert.match(preDeliveryBlocked.error ?? "", /not delivered.*fresh ask/i);
    // Even after the pane clears its dialog and switches to `working`, repeated waits MUST preserve `blocked`!
    localRex.statuses.set("block:local-pi", [
      { owner: { pid: process.pid, name: "pi" }, state: "working", msg: "Working on something else" },
    ]);
    const waitPreBlocked1 = await waitForPeerRequest(localRex, piLocalReg, preDeliveryBlocked.requestId, {
      waitMs: 900,
      env,
    });
    const waitPreBlocked2 = await waitForPeerRequest(localRex, piLocalReg, preDeliveryBlocked.requestId, {
      waitMs: 900,
      env,
    });
    assert.equal(waitPreBlocked1.status, "blocked");
    assert.equal(waitPreBlocked1.resumeCommand, undefined);
    assert.equal(waitPreBlocked2.status, "blocked");
    assert.equal(waitPreBlocked2.resumeCommand, undefined);
    assert.equal(getPeerRequestResult(preDeliveryBlocked.requestId, { env }).status, "blocked");
    assert.equal(getPeerRequestResult(preDeliveryBlocked.requestId, { env }).resumeCommand, undefined);

    // Case 6h (Legacy delivered record without `deliveredAt`): a pre-upgrade delivered request
    // carrying `preSendCursor` and `status: "blocked"` MUST still poll and recover its reply file!
    const legacyId = "legacy-delivered-blocked-01";
    const legacyReplyPath = join(stateDir, "replies", `${legacyId}.md`);
    saveRequestRecord(
      {
        requestId: legacyId,
        callerBlockId: "block:caller-1",
        callerHarness: "claude",
        targetBlockId: "block:local-pi",
        targetHarness: "pi",
        targetCwd: cwd,
        transcriptPath: piSessionPath,
        transcriptConfidence: "exact",
        preSendCursor: { entryCount: 0 },
        replyFilePath: legacyReplyPath,
        readOnlyMode: "advisory",
        status: "blocked",
        blockedKind: "approval",
        error: "Mid-turn approval in previous release",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      env,
    );
    writeFileSync(
      legacyReplyPath,
      `Legacy reply recovered after unblock\n${buildReplySentinel(legacyId)}\n`,
      "utf8",
    );
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    const legacyRecovered = await waitForPeerRequest(localRex, piLocalReg, legacyId, {
      waitMs: 3000,
      env,
    });
    assert.equal(legacyRecovered.status, "completed");
    assert.equal(legacyRecovered.replyMarkdown, "Legacy reply recovered after unblock");

    // Case 6i (Overlapping waits — `failed` saved concurrently before `blocked` branch saves):
    // Both waits AND `get_result` MUST agree on the stored `failed` outcome and diagnostic!
    writeFileSync(piSessionPath, "", "utf8");
    localRex.statuses.set("block:local-pi", [{ owner: { pid: process.pid, name: "pi" }, state: "idle" }]);
    const raceFailVsBlockedReq = await askPeer(localRex, piLocalReg, {
      target: "block:local-pi",
      prompt: "Worker exits while second waiter sees approval prompt",
      noWait: true,
      env,
    });
    const exitedClient: RexClient = {
      ...localRex,
      whoami: () => localRex.whoami(),
      listSessions: () => localRex.listSessions(),
      listWindows: () => localRex.listWindows(),
      inspectSession: (s) => localRex.inspectSession(s),
      listBlocks: () => localRex.listBlocks(),
      getBlockProcess: () => ({ last_exit: 1 }),
      getBlockProgramStatus: () => [],
      getBlockResumeRecords: () => [],
      getBlockTitle: () => "Pi",
      getBlockModes: () => ({}),
      captureBlock: () => "",
      submitText: () => {},
      openWindow: (o) => localRex.openWindow(o),
      openSplit: (o) => localRex.openSplit(o),
      closeBlock: (b) => localRex.closeBlock(b),
      closeWindow: () => localRex.closeWindow(),
    };
    const blockedClient: RexClient = {
      ...exitedClient,
      getBlockProcess: () => ({ foreground: { pid: process.pid, name: "pi", cwd } }),
      getBlockProgramStatus: () => {
        // Deterministically simulate waiter 1 saving terminal `failed` right before waiter 2's
        // `blocked` branch calls `saveRequestRecordAtomic`!
        const cur = readRequestRecord(raceFailVsBlockedReq.requestId, env);
        if (cur && cur.status !== "failed") {
          saveRequestRecord(
            { ...cur, status: "failed", error: "Target block:local-pi (pi) exited with status 1 before completing the reply." },
            env,
          );
        }
        return [
          { owner: { pid: process.pid, name: "pi" }, state: "blocked", kind: "approval", msg: "Stale approval" },
        ];
      },
    };
    const [firstExitOutcome, secondBlockedRace] = await Promise.all([
      waitForPeerRequest(blockedClient, piLocalReg, raceFailVsBlockedReq.requestId, {
        waitMs: 3000,
        env,
      }),
      waitForPeerRequest(exitedClient, piLocalReg, raceFailVsBlockedReq.requestId, {
        waitMs: 3000,
        env,
      }),
    ]);
    assert.equal(firstExitOutcome.status, "failed");
    assert.match(firstExitOutcome.error ?? "", /exited with status 1/);
    assert.equal(secondBlockedRace.status, "failed");
    assert.match(secondBlockedRace.error ?? "", /exited with status 1/);
    assert.equal(getPeerRequestResult(raceFailVsBlockedReq.requestId, { env }).status, "failed");

    // Case 6j (Remote declarative adapter with versioned interpreter binary + configured script arg):
    // `openWindow` MUST receive the full argv `["/opt/peer/bin/python3.12", "/opt/peer/agent.py", "--interactive"]`,
    // and discovery MUST enforce versioned-interpreter script identity, case-sensitive absolute script paths,
    // and relative script resolution against the pane's cwd!
    const pyDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-agent",
      displayName: "Python Agent",
      binaryNames: ["/opt/peer/bin/python3.12"],
      interactiveArgs: ["/opt/peer/agent.py", "--interactive"],
      readyPromptRegex: "ready>",
    });
    const pyDeclReg = new AdapterRegistry([pyDeclAdapter], { loadUserDeclarative: false });
    let capturedPyCmd: readonly string[] | undefined;
    const prevRemoteOpenWindow = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = (o) => {
      capturedPyCmd = o.command;
      remoteRex.blocks.push({
        block_id: "block:remote-py-decl",
        window_id: "window:remote-py-decl",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-py-decl", {
        foreground: {
          pid: 66001,
          name: "python3.12",
          path: "/opt/peer/bin/python3.12",
          script: "/opt/peer/agent.py",
          cwd: "/srv/py-app",
        },
      });
      remoteRex.statuses.set("block:remote-py-decl", []);
      remoteRex.screens.set("block:remote-py-decl", "ready>");
      return { window_id: "window:remote-py-decl", block_ids: ["block:remote-py-decl"] };
    };
    await spawnPeerInRex(remoteRex, pyDeclReg, {
      harness: "py-agent",
      cwd: "/srv/py-app",
      placement: { kind: "window", name: "py-remote" },
      env,
    });
    remoteRex.onOpenWindow = prevRemoteOpenWindow;
    assert.deepEqual(capturedPyCmd, ["/opt/peer/bin/python3.12", "/opt/peer/agent.py", "--interactive"]);

    // Unrelated reporting script (`/opt/peer/bin/python3.12` running `/srv/reports/report.py`) and
    // case-mismatched absolute script (`/opt/Peer/agent.py`) MUST NOT be discovered as `py-agent`!
    for (const bad of [
      { id: "block:remote-py-unrelated", pid: 66002, path: "/opt/peer/bin/python3.12", script: "/srv/reports/report.py" },
      { id: "block:remote-py-case", pid: 66003, path: "/opt/peer/bin/python3.12", script: "/opt/Peer/agent.py" },
    ]) {
      remoteRex.blocks.push({
        block_id: bad.id,
        window_id: "window:remote-py-decl",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set(bad.id, {
        foreground: {
          pid: bad.pid,
          name: "python3.12",
          path: bad.path,
          script: bad.script,
          cwd: "/srv/py-app",
        },
      });
      remoteRex.statuses.set(bad.id, []);
      remoteRex.screens.set(bad.id, "ready>");
    }
    const pyDisc = discoverAgents(remoteRex, pyDeclReg, {
      cwdFilter: "/srv/py-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      pyDisc.agents.map((a) => a.blockId),
      ["block:remote-py-decl"],
      "versioned interpreter adapter must exclude unrelated scripts and case-mismatched paths",
    );

    // Relative script (`tools/agent.py`) resolves against pane cwd and MUST NOT match `/srv/other/agent.py` by basename!
    const relPyAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-rel-agent",
      displayName: "Relative Python Agent",
      binaryNames: ["python3.12"],
      interactiveArgs: ["tools/agent.py"],
      readyPromptRegex: "ready>",
    });
    const relPyReg = new AdapterRegistry([relPyAdapter], { loadUserDeclarative: false });
    for (const relPane of [
      { id: "block:remote-py-rel-match", pid: 66004, script: "/srv/py-app/tools/agent.py" },
      { id: "block:remote-py-rel-other", pid: 66005, script: "/srv/other/agent.py" },
      { id: "block:remote-py-rel-sibling", pid: 66006, script: "/srv/py-app/other/agent.py" },
    ]) {
      remoteRex.blocks.push({
        block_id: relPane.id,
        window_id: "window:remote-py-decl",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set(relPane.id, {
        foreground: {
          pid: relPane.pid,
          name: "python3.12",
          path: "/usr/bin/python3.12",
          script: relPane.script,
          cwd: "/srv/py-app",
        },
      });
      remoteRex.statuses.set(relPane.id, []);
      remoteRex.screens.set(relPane.id, "ready>");
    }
    const relPyDisc = discoverAgents(remoteRex, relPyReg, {
      cwdFilter: "/srv/py-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      relPyDisc.agents.map((a) => a.blockId),
      ["block:remote-py-rel-match"],
      "relative configured script must match against pane cwd, never bare basename in another directory",
    );
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-py-decl"], env });
    const pyCleanupIds = new Set([
      "block:remote-py-decl",
      "block:remote-py-unrelated",
      "block:remote-py-case",
      "block:remote-py-rel-match",
      "block:remote-py-rel-other",
      "block:remote-py-rel-sibling",
    ]);
    remoteRex.blocks = remoteRex.blocks.filter((b) => !pyCleanupIds.has(b.block_id));

    // Case 6j-2 (Remote binary override on interpreter-backed adapter + ask after boot):
    // When `REX_AGENTS_REMOTE_BIN_PY_2D_AGENT=/usr/local/bin/python3.12` overrides the manifest's
    // `/opt/peer/bin/python3.12`, startup detection, discovery, and `askPeer` (`verifySendableNow`)
    // MUST accept the overridden interpreter while still excluding unrelated scripts!
    const pyOverrideEnv: NodeJS.ProcessEnv = {
      ...env,
      [getRemoteBinaryEnvVar("py-agent")]: "/usr/local/bin/python3.12",
    };
    let capturedOverrideCmd: readonly string[] | undefined;
    const prevRemoteOpenForOverride = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = (o) => {
      capturedOverrideCmd = o.command;
      remoteRex.blocks.push({
        block_id: "block:remote-py-override",
        window_id: "window:remote-py-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-py-override", {
        foreground: {
          pid: 66010,
          name: "python3.12",
          path: "/usr/local/bin/python3.12",
          script: "/opt/peer/agent.py",
          cwd: "/srv/py-app",
        },
      });
      remoteRex.statuses.set("block:remote-py-override", []);
      remoteRex.screens.set("block:remote-py-override", "ready>");
      return { window_id: "window:remote-py-override", block_ids: ["block:remote-py-override"] };
    };
    await spawnPeerInRex(remoteRex, pyDeclReg, {
      harness: "py-agent",
      cwd: "/srv/py-app",
      placement: { kind: "window", name: "py-override" },
      bootTimeoutMs: 4000,
      env: pyOverrideEnv,
    });
    remoteRex.onOpenWindow = prevRemoteOpenForOverride;
    assert.deepEqual(capturedOverrideCmd, ["/usr/local/bin/python3.12", "/opt/peer/agent.py", "--interactive"]);
    remoteRex.blocks.push({
      block_id: "block:remote-py-override-unrelated",
      window_id: "window:remote-py-override",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-py-override-unrelated", {
      foreground: {
        pid: 66011,
        name: "python3.12",
        path: "/usr/local/bin/python3.12",
        script: "/srv/reports/report.py",
        cwd: "/srv/py-app",
      },
    });
    remoteRex.statuses.set("block:remote-py-override-unrelated", []);
    remoteRex.screens.set("block:remote-py-override-unrelated", "ready>");
    const overrideDisc = discoverAgents(remoteRex, pyDeclReg, {
      cwdFilter: "/srv/py-app",
      idleOnly: true,
      env: pyOverrideEnv,
    });
    assert.deepEqual(
      overrideDisc.agents.map((a) => a.blockId),
      ["block:remote-py-override"],
      "remote binary override must discover the booted worker and still exclude unrelated scripts",
    );
    const prevRemoteSubmitForOverride = remoteRex.onSubmit;
    remoteRex.onSubmit = (blockId, text) => {
      if (blockId === "block:remote-py-override") {
        const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
        remoteRex.screens.set(
          blockId,
          `${text}\n\nOverridden remote python reply.\n${buildReplySentinel(reqId)}\nready>`,
        );
      }
    };
    const overrideAsk = await askPeer(remoteRex, pyDeclReg, {
      target: "py-agent",
      cwdFilter: "/srv/py-app",
      prompt: "Verify ask after remote interpreter override",
      waitReplyMs: 4000,
      env: pyOverrideEnv,
    });
    remoteRex.onSubmit = prevRemoteSubmitForOverride;
    assert.equal(overrideAsk.status, "completed");
    assert.match(overrideAsk.replyMarkdown ?? "", /Overridden remote python reply/);
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-py-override"], env: pyOverrideEnv });
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-py-override" && b.block_id !== "block:remote-py-override-unrelated",
    );

    // Case 6j-3 (Interpreter option with value before script + explicit `scriptPath`):
    // `interactiveArgs: ["-W", "ignore", "/opt/peer/agent.py", "--interactive"]` MUST NOT mistake
    // `"ignore"` for the script path; boot reaches readiness while unrelated scripts stay excluded!
    const pyFlagAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-flag-agent",
      displayName: "Python Flag Agent",
      binaryNames: ["/opt/peer/bin/python3.12"],
      interactiveArgs: ["-W", "ignore", "/opt/peer/agent.py", "--interactive"],
      readyPromptRegex: "ready>",
    });
    const pyFlagReg = new AdapterRegistry([pyFlagAdapter], { loadUserDeclarative: false });
    const prevRemoteOpenForFlags = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:remote-py-flag",
        window_id: "window:remote-py-flag",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-py-flag", {
        foreground: {
          pid: 66020,
          name: "python3.12",
          path: "/opt/peer/bin/python3.12",
          script: "/opt/peer/agent.py",
          cwd: "/srv/py-app",
        },
      });
      remoteRex.statuses.set("block:remote-py-flag", []);
      remoteRex.screens.set("block:remote-py-flag", "ready>");
      return { window_id: "window:remote-py-flag", block_ids: ["block:remote-py-flag"] };
    };
    await spawnPeerInRex(remoteRex, pyFlagReg, {
      harness: "py-flag-agent",
      cwd: "/srv/py-app",
      placement: { kind: "window", name: "py-flag" },
      bootTimeoutMs: 4000,
      env,
    });
    remoteRex.onOpenWindow = prevRemoteOpenForFlags;
    remoteRex.blocks.push({
      block_id: "block:remote-py-flag-other",
      window_id: "window:remote-py-flag",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-py-flag-other", {
      foreground: {
        pid: 66021,
        name: "python3.12",
        path: "/opt/peer/bin/python3.12",
        script: "/srv/reports/report.py",
        cwd: "/srv/py-app",
      },
    });
    remoteRex.statuses.set("block:remote-py-flag-other", []);
    remoteRex.screens.set("block:remote-py-flag-other", "ready>");
    const flagDisc = discoverAgents(remoteRex, pyFlagReg, {
      cwdFilter: "/srv/py-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      flagDisc.agents.map((a) => a.blockId),
      ["block:remote-py-flag"],
      "interpreter option values like -W ignore must not break script detection or match unrelated scripts",
    );
    // Explicit `scriptPath` pins script identity unambiguously even for extensionless runners with custom flags.
    const explicitScriptAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-explicit-script",
      displayName: "Explicit Script Agent",
      binaryNames: ["/opt/peer/bin/python3.12"],
      scriptPath: "/opt/peer/agent.py",
      interactiveArgs: ["--custom-opt", "ignore", "/opt/peer/agent.py"],
      readyPromptRegex: "ready>",
    });
    const explicitScriptReg = new AdapterRegistry([explicitScriptAdapter], { loadUserDeclarative: false });
    const explicitDisc = discoverAgents(remoteRex, explicitScriptReg, {
      cwdFilter: "/srv/py-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      explicitDisc.agents.map((a) => a.blockId),
      ["block:remote-py-flag"],
      "explicit manifest scriptPath must match only the declared script",
    );
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-py-flag"], env });
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-py-flag" && b.block_id !== "block:remote-py-flag-other",
    );

    // Case 6j-4 (Extensionless script followed by a script-argument path, e.g. `python3 runner templates/format.py`):
    // `extractConfiguredScript` MUST select `runner` (the first script operand), NOT `templates/format.py`!
    const pyRunnerAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-runner-agent",
      displayName: "Python Runner Agent",
      binaryNames: ["python3"],
      interactiveArgs: ["runner", "templates/format.py"],
      readyPromptRegex: "ready>",
    });
    const pyRunnerReg = new AdapterRegistry([pyRunnerAdapter], { loadUserDeclarative: false });
    for (const rp of [
      { id: "block:remote-py-runner", pid: 66030, script: "/srv/project/runner" },
      { id: "block:remote-py-template", pid: 66031, script: "/srv/project/templates/format.py" },
    ]) {
      remoteRex.blocks.push({
        block_id: rp.id,
        window_id: "window:remote-py-runner",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set(rp.id, {
        foreground: {
          pid: rp.pid,
          name: "python3",
          path: "/usr/bin/python3",
          script: rp.script,
          cwd: "/srv/project",
        },
      });
      remoteRex.statuses.set(rp.id, []);
      remoteRex.screens.set(rp.id, "ready>");
    }
    const runnerDisc = discoverAgents(remoteRex, pyRunnerReg, {
      cwdFilter: "/srv/project",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      runnerDisc.agents.map((a) => a.blockId),
      ["block:remote-py-runner"],
      "extensionless script operand `runner` must be selected instead of its template argument `templates/format.py`",
    );
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-py-runner" && b.block_id !== "block:remote-py-template",
    );

    // Case 6j-5 (Shell-backed worker `/bin/bash /opt/peer/agent.sh` alongside bare login shell and unrelated script):
    // Discovery MUST NOT drop a shell carrying script metadata; bare login shell and unrelated scripts stay excluded!
    const bashAgentAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "bash-agent",
      displayName: "Bash Agent",
      binaryNames: ["/bin/bash"],
      scriptPath: "/opt/peer/agent.sh",
      interactiveArgs: ["/opt/peer/agent.sh"],
      readyPromptRegex: "ready>",
    });
    const bashAgentReg = new AdapterRegistry([bashAgentAdapter], { loadUserDeclarative: false });
    const prevRemoteOpenForBash = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:remote-bash-worker",
        window_id: "window:remote-bash-worker",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-bash-worker", {
        foreground: {
          pid: 66040,
          name: "bash",
          path: "/bin/bash",
          script: "/opt/peer/agent.sh",
          cwd: "/srv/bash-app",
        },
      });
      remoteRex.statuses.set("block:remote-bash-worker", []);
      remoteRex.screens.set("block:remote-bash-worker", "ready>");
      return { window_id: "window:remote-bash-worker", block_ids: ["block:remote-bash-worker"] };
    };
    await spawnPeerInRex(remoteRex, bashAgentReg, {
      harness: "bash-agent",
      cwd: "/srv/bash-app",
      placement: { kind: "window", name: "bash-worker" },
      bootTimeoutMs: 4000,
      env,
    });
    remoteRex.onOpenWindow = prevRemoteOpenForBash;
    // Add a bare login shell and an unrelated bash script in the same cwd.
    remoteRex.blocks.push(
      {
        block_id: "block:remote-bash-login",
        window_id: "window:remote-bash-worker",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-bash-other",
        window_id: "window:remote-bash-worker",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
    );
    remoteRex.processes.set("block:remote-bash-login", {
      foreground: { pid: 66041, name: "bash", path: "/bin/bash", cwd: "/srv/bash-app" },
    });
    remoteRex.statuses.set("block:remote-bash-login", []);
    remoteRex.screens.set("block:remote-bash-login", "ready>");
    remoteRex.processes.set("block:remote-bash-other", {
      foreground: {
        pid: 66042,
        name: "bash",
        path: "/bin/bash",
        script: "/srv/other/deploy.sh",
        cwd: "/srv/bash-app",
      },
    });
    remoteRex.statuses.set("block:remote-bash-other", []);
    remoteRex.screens.set("block:remote-bash-other", "ready>");
    const bashDisc = discoverAgents(remoteRex, bashAgentReg, {
      cwdFilter: "/srv/bash-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      bashDisc.agents.map((a) => a.blockId),
      ["block:remote-bash-worker"],
      "shell-backed worker must be discovered after boot while bare login shell and unrelated script stay excluded",
    );
    // In Bash, `-e` is exit-on-error (NOT eval!), so `interactiveArgs: ["-e", "/opt/peer/agent.sh"]`
    // (without explicit `scriptPath`) MUST still infer `/opt/peer/agent.sh` and discover the worker PID!
    const bashExitOnErrAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "bash-e-agent",
      displayName: "Bash -e Agent",
      binaryNames: ["/bin/bash"],
      interactiveArgs: ["-e", "/opt/peer/agent.sh"],
      readyPromptRegex: "ready>",
    });
    const bashExitOnErrReg = new AdapterRegistry([bashExitOnErrAdapter], { loadUserDeclarative: false });
    const bashFlagDisc = discoverAgents(remoteRex, bashExitOnErrReg, {
      cwdFilter: "/srv/bash-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      bashFlagDisc.agents.map((a) => ({ blockId: a.blockId, pid: a.harnessPid })),
      [{ blockId: "block:remote-bash-worker", pid: 66040 }],
      "bash -e /opt/peer/agent.sh must infer script path and discover the worker PID",
    );
    // Bash `-O extglob` and `+O extglob` consume the shopt name as option value; a decoy pane running
    // `/srv/bash-app/extglob` MUST be excluded while `/opt/peer/agent.sh` (PID 66040) is discovered!
    remoteRex.blocks.push({
      block_id: "block:remote-bash-extglob-decoy",
      window_id: "window:remote-bash-worker",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-bash-extglob-decoy", {
      foreground: {
        pid: 66043,
        name: "bash",
        path: "/bin/bash",
        script: "/srv/bash-app/extglob",
        cwd: "/srv/bash-app",
      },
    });
    remoteRex.statuses.set("block:remote-bash-extglob-decoy", []);
    remoteRex.screens.set("block:remote-bash-extglob-decoy", "ready>");
    for (const shoptFlag of ["-O", "+O"] as const) {
      const bashShoptAdapter = createDeclarativeAdapter({
        schemaVersion: 1,
        id: shoptFlag === "-O" ? "bash-minus-o" : "bash-plus-o",
        displayName: `Bash ${shoptFlag} Agent`,
        binaryNames: ["/bin/bash"],
        interactiveArgs: [shoptFlag, "extglob", "/opt/peer/agent.sh"],
        readyPromptRegex: "ready>",
      });
      const bashShoptReg = new AdapterRegistry([bashShoptAdapter], { loadUserDeclarative: false });
      const shoptDisc = discoverAgents(remoteRex, bashShoptReg, {
        cwdFilter: "/srv/bash-app",
        idleOnly: true,
        env,
      });
      assert.deepEqual(
        shoptDisc.agents.map((a) => ({ blockId: a.blockId, pid: a.harnessPid })),
        [{ blockId: "block:remote-bash-worker", pid: 66040 }],
        `bash ${shoptFlag} extglob /opt/peer/agent.sh must discover worker PID 66040 and exclude extglob decoy`,
      );
    }
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-bash-extglob-decoy");
    // While the shell-backed worker (in `/srv/bash-app`) runs a foreground `sh` child in a DIFFERENT
    // directory (`/srv/other-project`), ordinary discovery MUST still list it with the parent harness's
    // cwd (`/srv/bash-app`), `idleOnly` MUST exclude it until the child exits, AND an ask scoped to
    // the child's directory (`/srv/other-project`) MUST NOT select it (0 submissions)!
    remoteRex.processes.set("block:remote-bash-worker", {
      foreground: { pid: 66045, name: "sh", path: "/bin/sh", cwd: "/srv/other-project" },
      ancestors: [
        {
          pid: 66040,
          name: "bash",
          path: "/bin/bash",
          script: "/opt/peer/agent.sh",
          cwd: "/srv/bash-app",
        },
      ],
    });
    const bashBusyAll = discoverAgents(remoteRex, bashAgentReg, {
      cwdFilter: "/srv/bash-app",
      env,
    });
    assert.deepEqual(
      bashBusyAll.agents.map((a) => ({
        blockId: a.blockId,
        pid: a.harnessPid,
        cwd: a.cwd,
        isForegroundItself: a.isForegroundItself,
        isReadyToReceive: a.isReadyToReceive,
      })),
      [
        {
          blockId: "block:remote-bash-worker",
          pid: 66040,
          cwd: "/srv/bash-app",
          isForegroundItself: false,
          isReadyToReceive: false,
        },
      ],
      "ordinary discovery must retain a shell-backed worker with its own cwd while a shell child runs elsewhere",
    );
    let childCwdSubmits = 0;
    const prevSubmitForChildCwd = remoteRex.onSubmit;
    remoteRex.onSubmit = () => {
      childCwdSubmits++;
    };
    await assert.rejects(
      () =>
        askPeer(remoteRex, bashAgentReg, {
          target: "bash-agent",
          cwdFilter: "/srv/other-project",
          prompt: "Must not cross into /srv/bash-app via child cwd",
          waitReplyMs: 1000,
          env,
        }),
      /No peer agent panes found/,
    );
    remoteRex.onSubmit = prevSubmitForChildCwd;
    assert.equal(childCwdSubmits, 0, "ask scoped to child cwd must make zero submissions to parent worker");
    const bashBusyIdle = discoverAgents(remoteRex, bashAgentReg, {
      cwdFilter: "/srv/bash-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      bashBusyIdle.agents.map((a) => a.blockId),
      [],
      "idleOnly discovery must exclude the shell-backed worker while its shell child is running",
    );
    // Once the `sh` child exits, the worker returns to foreground and accepts `askPeer`.
    remoteRex.processes.set("block:remote-bash-worker", {
      foreground: {
        pid: 66040,
        name: "bash",
        path: "/bin/bash",
        script: "/opt/peer/agent.sh",
        cwd: "/srv/bash-app",
      },
    });
    const prevRemoteSubmitForBash = remoteRex.onSubmit;
    remoteRex.onSubmit = (blockId, text) => {
      if (blockId === "block:remote-bash-worker") {
        const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
        remoteRex.screens.set(
          blockId,
          `${text}\nBash worker reply.\n${buildReplySentinel(reqId)}\nready>`,
        );
      }
    };
    const bashAsk = await askPeer(remoteRex, bashAgentReg, {
      target: "bash-agent",
      cwdFilter: "/srv/bash-app",
      prompt: "Verify bash worker ask",
      waitReplyMs: 4000,
      env,
    });
    remoteRex.onSubmit = prevRemoteSubmitForBash;
    assert.equal(bashAsk.status, "completed");
    assert.match(bashAsk.replyMarkdown ?? "", /Bash worker reply/);
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-bash-worker"], env });
    const bashCleanupIds = new Set([
      "block:remote-bash-worker",
      "block:remote-bash-login",
      "block:remote-bash-other",
    ]);
    remoteRex.blocks = remoteRex.blocks.filter((b) => !bashCleanupIds.has(b.block_id));

    // Case 6j-6 (Built-in adapter remote binary override, e.g. `REX_AGENTS_REMOTE_BIN_AIDER=/opt/bin/aider-stable`):
    // Boot detection, discovery, and pre-send verification MUST recognize the overridden executable
    // across its first ask while excluding a differently-pathed `/usr/bin/aider-stable` process!
    const aiderOverrideEnv: NodeJS.ProcessEnv = {
      ...env,
      REX_AGENTS_REMOTE_BIN_AIDER: "/opt/bin/aider-stable",
    };
    let capturedAiderCmd: readonly string[] | undefined;
    const prevRemoteOpenForAider = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = (o) => {
      capturedAiderCmd = o.command;
      remoteRex.blocks.push({
        block_id: "block:remote-aider-override",
        window_id: "window:remote-aider-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-aider-override", {
        foreground: {
          pid: 66050,
          name: "aider-stable",
          path: "/opt/bin/aider-stable",
          cwd: "/srv/aider-app",
        },
      });
      remoteRex.statuses.set("block:remote-aider-override", []);
      remoteRex.screens.set("block:remote-aider-override", "ask> ");
      return { window_id: "window:remote-aider-override", block_ids: ["block:remote-aider-override"] };
    };
    await spawnPeerInRex(remoteRex, registry, {
      harness: "aider",
      cwd: "/srv/aider-app",
      placement: { kind: "window", name: "aider-override" },
      bootTimeoutMs: 4000,
      env: aiderOverrideEnv,
    });
    remoteRex.onOpenWindow = prevRemoteOpenForAider;
    assert.deepEqual(capturedAiderCmd, ["/opt/bin/aider-stable", "--no-auto-commits", "--no-show-release-notes"]);
    remoteRex.blocks.push({
      block_id: "block:remote-aider-wrong-path",
      window_id: "window:remote-aider-override",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-aider-wrong-path", {
      foreground: {
        pid: 66051,
        name: "aider-stable",
        path: "/usr/bin/aider-stable",
        cwd: "/srv/aider-app",
      },
    });
    remoteRex.statuses.set("block:remote-aider-wrong-path", []);
    remoteRex.screens.set("block:remote-aider-wrong-path", "ask> ");
    const aiderDisc = discoverAgents(remoteRex, registry, {
      harnessFilter: "aider",
      cwdFilter: "/srv/aider-app",
      idleOnly: true,
      env: aiderOverrideEnv,
    });
    assert.deepEqual(
      aiderDisc.agents.map((a) => a.blockId),
      ["block:remote-aider-override"],
      "built-in adapter remote binary override must discover exact overridden path and exclude other paths",
    );
    const prevRemoteSubmitForAider = remoteRex.onSubmit;
    remoteRex.onSubmit = (blockId, text) => {
      if (blockId === "block:remote-aider-override") {
        const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
        remoteRex.screens.set(
          blockId,
          `${text}\nRenamed remote aider reply.\n${buildReplySentinel(reqId)}\nask> `,
        );
      }
    };
    const aiderAsk = await askPeer(remoteRex, registry, {
      target: "aider",
      cwdFilter: "/srv/aider-app",
      prompt: "Verify renamed remote aider ask",
      waitReplyMs: 4000,
      env: aiderOverrideEnv,
    });
    remoteRex.onSubmit = prevRemoteSubmitForAider;
    assert.equal(aiderAsk.status, "completed");
    assert.match(aiderAsk.replyMarkdown ?? "", /Renamed remote aider reply/);
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-aider-override"], env: aiderOverrideEnv });
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-aider-override" && b.block_id !== "block:remote-aider-wrong-path",
    );

    // Case 6j-7 (Declarative non-interpreter absolute paths & overrides must reject same-basename decoys
    // while keeping name-only fallback):
    // Check BOTH manifest `binaryNames: ["worker-cli"]` with override `/opt/bin/worker-stable` AND
    // manifest `binaryNames: ["/opt/bin/worker-stable"]` (with or without override) against:
    // exact path, conflicting `/usr/bin/worker-stable`, and a name-only record!
    const workerDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "worker-agent",
      displayName: "Worker Agent",
      binaryNames: ["worker-cli"],
      readyPromptRegex: "ready>",
    });
    const workerAbsDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "worker-abs-agent",
      displayName: "Worker Abs Agent",
      binaryNames: ["/opt/bin/worker-stable"],
      readyPromptRegex: "ready>",
    });
    const workerDeclReg = new AdapterRegistry([workerDeclAdapter], { loadUserDeclarative: false });
    const workerAbsDeclReg = new AdapterRegistry([workerAbsDeclAdapter], { loadUserDeclarative: false });
    const workerOverrideEnv: NodeJS.ProcessEnv = {
      ...env,
      [getRemoteBinaryEnvVar("worker-agent")]: "/opt/bin/worker-stable",
      [getRemoteBinaryEnvVar("worker-abs-agent")]: "/opt/bin/worker-stable",
    };
    remoteRex.blocks.push(
      {
        block_id: "block:remote-worker-exact",
        window_id: "window:remote-worker-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-worker-decoy",
        window_id: "window:remote-worker-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-worker-name-only",
        window_id: "window:remote-worker-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-worker-argv0-exact",
        window_id: "window:remote-worker-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-worker-argv0-decoy",
        window_id: "window:remote-worker-override",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
    );
    remoteRex.processes.set("block:remote-worker-exact", {
      foreground: { pid: 66060, name: "worker-stable", path: "/opt/bin/worker-stable", cwd: "/srv/worker-app" },
    });
    remoteRex.statuses.set("block:remote-worker-exact", []);
    remoteRex.screens.set("block:remote-worker-exact", "ready>");
    remoteRex.processes.set("block:remote-worker-decoy", {
      foreground: { pid: 66061, name: "worker-stable", path: "/usr/bin/worker-stable", cwd: "/srv/worker-app" },
    });
    remoteRex.statuses.set("block:remote-worker-decoy", []);
    remoteRex.screens.set("block:remote-worker-decoy", "ready>");
    remoteRex.processes.set("block:remote-worker-name-only", {
      foreground: { pid: 66062, name: "worker-stable", cwd: "/srv/worker-app" },
    });
    remoteRex.statuses.set("block:remote-worker-name-only", []);
    remoteRex.screens.set("block:remote-worker-name-only", "ready>");
    remoteRex.processes.set("block:remote-worker-argv0-exact", {
      foreground: { pid: 66063, name: "worker-stable", argv0: "/opt/bin/worker-stable", cwd: "/srv/worker-app" },
    });
    remoteRex.statuses.set("block:remote-worker-argv0-exact", []);
    remoteRex.screens.set("block:remote-worker-argv0-exact", "ready>");
    remoteRex.processes.set("block:remote-worker-argv0-decoy", {
      foreground: { pid: 66064, name: "worker-stable", argv0: "/usr/bin/worker-stable", cwd: "/srv/worker-app" },
    });
    remoteRex.statuses.set("block:remote-worker-argv0-decoy", []);
    remoteRex.screens.set("block:remote-worker-argv0-decoy", "ready>");
    const expectedWorkerMatches = [
      "block:remote-worker-exact",
      "block:remote-worker-name-only",
      "block:remote-worker-argv0-exact",
    ];
    const workerDisc = discoverAgents(remoteRex, workerDeclReg, {
      cwdFilter: "/srv/worker-app",
      idleOnly: true,
      env: workerOverrideEnv,
    });
    assert.deepEqual(
      workerDisc.agents.map((a) => a.blockId),
      expectedWorkerMatches,
      "declarative absolute override must match exact path/argv0 and bare name while excluding conflicting path/argv0",
    );
    const workerAbsDiscWithOverride = discoverAgents(remoteRex, workerAbsDeclReg, {
      cwdFilter: "/srv/worker-app",
      idleOnly: true,
      env: workerOverrideEnv,
    });
    assert.deepEqual(
      workerAbsDiscWithOverride.agents.map((a) => a.blockId),
      expectedWorkerMatches,
      "declarative absolute manifest with override must exclude conflicting path and argv0 decoys",
    );
    const workerAbsDiscNoOverride = discoverAgents(remoteRex, workerAbsDeclReg, {
      cwdFilter: "/srv/worker-app",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      workerAbsDiscNoOverride.agents.map((a) => a.blockId),
      expectedWorkerMatches,
      "declarative absolute manifest without override must exclude conflicting path and argv0 decoys",
    );
    const workerCleanupIds = new Set([
      "block:remote-worker-exact",
      "block:remote-worker-decoy",
      "block:remote-worker-name-only",
      "block:remote-worker-argv0-exact",
      "block:remote-worker-argv0-decoy",
    ]);
    remoteRex.blocks = remoteRex.blocks.filter((b) => !workerCleanupIds.has(b.block_id));

    // Case 6j-8 (Direct `fanoutPeers` API rejects remote-bound RexClient in headless mode with 0 launches):
    const spyFanoutMarker = join(tmp, "direct-fanout-headless-spy.txt");
    const spyFanoutBin = join(tmp, "spy-headless-worker");
    writeFileSync(spyFanoutBin, `#!/bin/sh\necho launched > "${spyFanoutMarker}"\n`, { mode: 0o755 });
    const spyHeadlessAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "spy-headless",
      displayName: "Spy Headless",
      binaryNames: [spyFanoutBin],
      headless: { args: [], promptMode: "last_arg", outputFormat: "text" },
    });
    const spyHeadlessReg = new AdapterRegistry([spyHeadlessAdapter], { loadUserDeclarative: false });
    const remoteCliClient = new CliRexClient({ binaryPath: "/nonexistent/rex", server: "remote-fixture" });
    await assert.rejects(
      () =>
        fanoutPeers(remoteCliClient, spyHeadlessReg, {
          harnesses: ["spy-headless"],
          mode: "headless",
          prompt: "Must refuse remote client in headless fanout",
          env,
        }),
      /Cannot combine host "remote-fixture" with mode="headless"/,
    );
    assert.equal(existsSync(spyFanoutMarker), false, "direct remote headless fanout must launch zero local workers");

    // Case 6j-9 (`python3 -m worker_module format.py` and `-c` module/command modes MUST stop script inference
    // so an unrelated standalone script `/srv/child/format.py` is NEVER matched):
    const pyModAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-mod-agent",
      displayName: "Python Module Agent",
      binaryNames: ["python3"],
      interactiveArgs: ["-m", "worker_module", "format.py"],
      readyPromptRegex: "ready>",
    });
    const pyModAttachedAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-mod-attached-agent",
      displayName: "Python Attached Module Agent",
      binaryNames: ["python3"],
      interactiveArgs: ["-mworker_module", "format.py"],
      readyPromptRegex: "ready>",
    });
    const pyCmdAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-cmd-agent",
      displayName: "Python Cmd Agent",
      binaryNames: ["python3"],
      interactiveArgs: ["-c", "import worker", "format.py"],
      readyPromptRegex: "ready>",
    });
    const pyModReg = new AdapterRegistry([pyModAdapter, pyModAttachedAdapter, pyCmdAdapter], {
      loadUserDeclarative: false,
    });
    remoteRex.blocks.push({
      block_id: "block:remote-py-standalone-format",
      window_id: "window:remote-py-mod",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-py-standalone-format", {
      foreground: {
        pid: 66070,
        name: "python3",
        path: "/usr/bin/python3",
        script: "/srv/child/format.py",
        cwd: "/srv/child",
      },
    });
    remoteRex.statuses.set("block:remote-py-standalone-format", []);
    remoteRex.screens.set("block:remote-py-standalone-format", "ready>");
    const pyModDisc = discoverAgents(remoteRex, pyModReg, {
      cwdFilter: "/srv/child",
      idleOnly: true,
      env,
    });
    assert.deepEqual(
      pyModDisc.agents.map((a) => a.blockId),
      [],
      "-m/-c module and command modes must not infer trailing arguments like format.py as a worker script",
    );
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-py-standalone-format");

    // Case 6j-10 (OSC 7501 app name owned by ancestor worker PID 202 in `/srv/worker` while foreground
    // Python child PID 101 runs in `/srv/child` with no script):
    // Discovery MUST require `st.rootOwnerPid === entry.pid`, selecting PID 202 in `/srv/worker`
    // and excluding the pane from `/srv/child`!
    const pyOscAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-osc-agent",
      displayName: "Python OSC Agent",
      binaryNames: ["python3"],
      osc7501AppNames: ["py-osc-agent"],
      readyPromptRegex: "ready>",
    });
    const pyOscReg = new AdapterRegistry([pyOscAdapter], { loadUserDeclarative: false });
    remoteRex.blocks.push({
      block_id: "block:remote-py-osc-tree",
      window_id: "window:remote-py-osc",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-py-osc-tree", {
      foreground: { pid: 101, name: "python3", path: "/usr/bin/python3", cwd: "/srv/child" },
      ancestors: [{ pid: 202, name: "python3", path: "/usr/bin/python3", cwd: "/srv/worker" }],
    });
    remoteRex.statuses.set("block:remote-py-osc-tree", [
      { owner: { pid: 202, name: "python3" }, app: "py-osc-agent", state: "working" },
    ]);
    remoteRex.screens.set("block:remote-py-osc-tree", "working...");
    const oscWorkerDisc = discoverAgents(remoteRex, pyOscReg, {
      cwdFilter: "/srv/worker",
      env,
    });
    assert.deepEqual(
      oscWorkerDisc.agents.map((a) => ({
        blockId: a.blockId,
        pid: a.harnessPid,
        cwd: a.cwd,
        isForegroundItself: a.isForegroundItself,
      })),
      [
        {
          blockId: "block:remote-py-osc-tree",
          pid: 202,
          cwd: "/srv/worker",
          isForegroundItself: false,
        },
      ],
      "OSC app match must attribute the pane to owning ancestor PID 202 in /srv/worker",
    );
    const oscChildDisc = discoverAgents(remoteRex, pyOscReg, {
      cwdFilter: "/srv/child",
      env,
    });
    assert.deepEqual(
      oscChildDisc.agents.map((a) => a.blockId),
      [],
      "foreground child PID 101 must not inherit ancestor OSC app identity into /srv/child",
    );
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-py-osc-tree");

    // Case 6j-11 (Remote interpreter override selects the matched interpreter's option grammar, AND
    // standard Lua executables `lua`, `lua5.4`, `luajit` all use the Lua option grammar):
    const wrapperOverrideAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "wrapper-py-agent",
      displayName: "Wrapper Py Agent",
      binaryNames: ["example-wrapper"],
      interactiveArgs: ["-W", "ignore", "/srv/peer/worker.py"],
      readyPromptRegex: "ready>",
    });
    const wrapperOverrideReg = new AdapterRegistry([wrapperOverrideAdapter], { loadUserDeclarative: false });
    const wrapperPyEnv: NodeJS.ProcessEnv = {
      ...env,
      [getRemoteBinaryEnvVar("wrapper-py-agent")]: "/usr/bin/python3",
    };
    remoteRex.blocks.push(
      {
        block_id: "block:remote-wrapper-py-hit",
        window_id: "window:remote-wrapper-py",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
      {
        block_id: "block:remote-wrapper-py-other",
        window_id: "window:remote-wrapper-py",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      },
    );
    remoteRex.processes.set("block:remote-wrapper-py-hit", {
      foreground: {
        pid: 66080,
        name: "python3",
        path: "/usr/bin/python3",
        script: "/srv/peer/worker.py",
        cwd: "/srv/peer",
      },
    });
    remoteRex.statuses.set("block:remote-wrapper-py-hit", []);
    remoteRex.screens.set("block:remote-wrapper-py-hit", "ready>");
    remoteRex.processes.set("block:remote-wrapper-py-other", {
      foreground: {
        pid: 66081,
        name: "python3",
        path: "/usr/bin/python3",
        script: "/srv/peer/other.py",
        cwd: "/srv/peer",
      },
    });
    remoteRex.statuses.set("block:remote-wrapper-py-other", []);
    remoteRex.screens.set("block:remote-wrapper-py-other", "ready>");
    const wrapperPyDisc = discoverAgents(remoteRex, wrapperOverrideReg, {
      cwdFilter: "/srv/peer",
      idleOnly: true,
      env: wrapperPyEnv,
    });
    assert.deepEqual(
      wrapperPyDisc.agents.map((a) => ({ blockId: a.blockId, pid: a.harnessPid })),
      [{ blockId: "block:remote-wrapper-py-hit", pid: 66080 }],
      "remote python3 override must use Python option grammar to skip -W ignore and select worker.py",
    );
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-wrapper-py-hit" && b.block_id !== "block:remote-wrapper-py-other",
    );

    // Lua (`lua`, `lua5.4`, `luajit`) with `-l math /srv/peer/worker.lua` must all skip `-l math` and discover worker.lua!
    for (const [idx, luaBin] of (["lua", "lua5.4", "luajit"] as const).entries()) {
      const luaAdapter = createDeclarativeAdapter({
        schemaVersion: 1,
        id: `lua-agent-${idx}`,
        displayName: `Lua Agent ${luaBin}`,
        binaryNames: [luaBin],
        interactiveArgs: ["-l", "math", "/srv/peer/worker.lua"],
        readyPromptRegex: "ready>",
      });
      const luaReg = new AdapterRegistry([luaAdapter], { loadUserDeclarative: false });
      const hitId = `block:remote-lua-hit-${idx}`;
      const otherId = `block:remote-lua-other-${idx}`;
      remoteRex.blocks.push(
        {
          block_id: hitId,
          window_id: "window:remote-lua",
          creator_name: "com.superlogical.terminal",
          host_id: remoteRex.who.host_id,
        },
        {
          block_id: otherId,
          window_id: "window:remote-lua",
          creator_name: "com.superlogical.terminal",
          host_id: remoteRex.who.host_id,
        },
      );
      remoteRex.processes.set(hitId, {
        foreground: {
          pid: 66090 + idx * 2,
          name: luaBin,
          path: `/usr/bin/${luaBin}`,
          script: "/srv/peer/worker.lua",
          cwd: "/srv/peer",
        },
      });
      remoteRex.statuses.set(hitId, []);
      remoteRex.screens.set(hitId, "ready>");
      remoteRex.processes.set(otherId, {
        foreground: {
          pid: 66091 + idx * 2,
          name: luaBin,
          path: `/usr/bin/${luaBin}`,
          script: "/srv/peer/other.lua",
          cwd: "/srv/peer",
        },
      });
      remoteRex.statuses.set(otherId, []);
      remoteRex.screens.set(otherId, "ready>");
      const luaDisc = discoverAgents(remoteRex, luaReg, {
        cwdFilter: "/srv/peer",
        idleOnly: true,
        env,
      });
      assert.deepEqual(
        luaDisc.agents.map((a) => a.blockId),
        [hitId],
        `${luaBin} with -l math must infer /srv/peer/worker.lua and exclude unrelated Lua scripts`,
      );
      remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== hitId && b.block_id !== otherId);
    }

    // Case 6j-12 (Queued remote ask where the worker changes checkout with the SAME PID before delivery):
    // `verifySendableNow` MUST re-check the live harness PID's cwd against the original `--cwd` scope
    // and fail permanently with ZERO submissions!
    remoteRex.blocks.push({
      block_id: "block:remote-cwd-drift",
      window_id: "window:remote-cwd-drift",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-cwd-drift", {
      foreground: { pid: 66100, name: "claude", cwd: "/srv/project-a" },
    });
    remoteRex.statuses.set("block:remote-cwd-drift", [
      { owner: { pid: 66100, name: "claude" }, app: "claude", state: "idle" },
    ]);
    remoteRex.screens.set("block:remote-cwd-drift", "❯ ");
    let driftProcReads = 0;
    let driftSubmits = 0;
    const origRemoteGetProcForDrift = remoteRex.getBlockProcess.bind(remoteRex);
    const prevRemoteSubmitForDrift = remoteRex.onSubmit;
    remoteRex.onSubmit = (blockId) => {
      if (blockId === "block:remote-cwd-drift") driftSubmits++;
    };
    remoteRex.getBlockProcess = (blockId: string) => {
      if (blockId === "block:remote-cwd-drift") {
        driftProcReads++;
        if (driftProcReads >= 2) {
          return {
            foreground: { pid: 66100, name: "claude", cwd: "/srv/project-b" },
          };
        }
      }
      return origRemoteGetProcForDrift(blockId);
    };
    const driftAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-cwd-drift",
      cwdFilter: "/srv/project-a",
      prompt: "Must not deliver after worker cd'd to /srv/project-b",
      waitReplyMs: 2000,
      env,
    });
    remoteRex.getBlockProcess = origRemoteGetProcForDrift;
    remoteRex.onSubmit = prevRemoteSubmitForDrift;
    assert.equal(driftAsk.status, "failed");
    assert.equal(driftSubmits, 0, "worker that changed checkout before delivery must receive zero submissions");
    assert.match(driftAsk.error ?? "", /changed working directory.*\/srv\/project-b.*outside requested remote scope/);
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-cwd-drift");

    // Local sibling-worktree drift and missing-cwd drift at delivery MUST ALSO fail with ZERO submissions
    // because default local asks disable sibling worktrees (`allowSiblingWorktrees: false`) and require a cwd!
    const wtRoot = join(tmp, "local-wt-scope");
    const wtMain = join(wtRoot, "main");
    const wtSibling = join(wtRoot, "sibling");
    mkdirSync(wtMain, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: wtMain });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wtMain });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: wtMain });
    writeFileSync(join(wtMain, "README.md"), "wt test\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: wtMain });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wtMain });
    execFileSync("git", ["worktree", "add", "-q", "-b", "sibling-branch", wtSibling], { cwd: wtMain });
    const prevProcessCwd = process.cwd();
    try {
      process.chdir(wtMain);
      for (const driftCase of [
        { name: "sibling worktree", nextCwd: wtSibling, expectRe: /outside caller repository scope/ },
        { name: "missing cwd", nextCwd: "", expectRe: /no verifiable current working directory/ },
      ]) {
        const blockId = `block:local-drift-${driftCase.name.replace(/\s+/g, "-")}`;
        attachClaudePane(localRex, {
          blockId,
          windowId: "window:peer",
          pid: process.pid,
          cwd: wtMain,
          screen: "❯ ",
        });
        // Include a saved resume record still naming `wtMain` (without an owner PID) to prove
        // `verifySendableNow` NEVER falls back to a stale resume record when the live cwd is empty!
        localRex.resumes.set(blockId, [{ program: "claude", cwd: wtMain }]);
        let localDriftReads = 0;
        let localDriftSubmits = 0;
        const origLocalProcForDrift = localRex.getBlockProcess.bind(localRex);
        const prevLocalSubmitForDrift = localRex.onSubmit;
        localRex.onSubmit = (bid) => {
          if (bid === blockId) localDriftSubmits++;
        };
        localRex.getBlockProcess = (bid: string) => {
          if (bid === blockId) {
            localDriftReads++;
            if (localDriftReads >= 2) {
              return { foreground: { pid: process.pid, name: "claude", cwd: driftCase.nextCwd } };
            }
          }
          return origLocalProcForDrift(bid);
        };
        const localDriftAsk = await askPeer(localRex, registry, {
          target: blockId,
          prompt: `Must refuse ${driftCase.name} drift`,
          waitReplyMs: 2000,
          env,
        });
        localRex.getBlockProcess = origLocalProcForDrift;
        localRex.onSubmit = prevLocalSubmitForDrift;
        assert.equal(localDriftAsk.status, "failed");
        assert.equal(localDriftSubmits, 0, `local ${driftCase.name} drift must make zero submissions`);
        assert.match(localDriftAsk.error ?? "", driftCase.expectRe);
        localRex.blocks = localRex.blocks.filter((b) => b.block_id !== blockId);
      }

      // Local `spawnPeerInRex` (with `initialPrompt`) and local `fanoutPeers` (pane mode) with an
      // explicit `--cwd` (`packages/a`) MUST preserve that subdir filter into `askPeer` so a worker
      // moving to `packages/b` in the SAME worktree receives ZERO submissions!
      const pkgA = join(wtMain, "packages", "a");
      const pkgB = join(wtMain, "packages", "b");
      mkdirSync(pkgA, { recursive: true });
      mkdirSync(pkgB, { recursive: true });
      const localBinDir = join(tmp, "local-drift-bin");
      mkdirSync(localBinDir, { recursive: true });
      const fakeLocalWorkerBin = join(localBinDir, "local-drift-cli");
      writeFileSync(fakeLocalWorkerBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const localDriftAdapter = createDeclarativeAdapter({
        schemaVersion: 1,
        id: "local-drift-agent",
        displayName: "Local Drift Agent",
        binaryNames: ["local-drift-cli"],
        envOverrideVar: "LOCAL_DRIFT_CLI_PATH",
        readyPromptRegex: "ready>",
      });
      const localDriftReg = new AdapterRegistry([localDriftAdapter], { loadUserDeclarative: false });
      const localDriftEnv: NodeJS.ProcessEnv = { ...env, LOCAL_DRIFT_CLI_PATH: fakeLocalWorkerBin };

      // 1) Local `spawnPeerInRex` with explicit `cwd: pkgA` drifting to `pkgB` before `verifySendableNow`:
      let spawnDriftReads = 0;
      let spawnDriftSubmits = 0;
      const prevLocalOpenForDrift = localRex.onOpenWindow;
      const prevLocalSubForSpawnDrift = localRex.onSubmit;
      const origLocalProcForSpawnDrift = localRex.getBlockProcess.bind(localRex);
      localRex.onOpenWindow = () => {
        localRex.blocks.push({
          block_id: "block:local-spawn-subdir-drift",
          window_id: "window:local-spawn-subdir-drift",
          creator_name: "com.superlogical.terminal",
          host_id: localRex.who.host_id,
        });
        localRex.processes.set("block:local-spawn-subdir-drift", {
          foreground: { pid: process.pid, name: "local-drift-cli", path: fakeLocalWorkerBin, cwd: pkgA },
        });
        localRex.statuses.set("block:local-spawn-subdir-drift", []);
        localRex.screens.set("block:local-spawn-subdir-drift", "ready>");
        return { window_id: "window:local-spawn-subdir-drift", block_ids: ["block:local-spawn-subdir-drift"] };
      };
      localRex.onSubmit = (bid) => {
        if (bid === "block:local-spawn-subdir-drift") spawnDriftSubmits++;
      };
      localRex.getBlockProcess = (bid: string) => {
        if (bid === "block:local-spawn-subdir-drift") {
          spawnDriftReads++;
          // Read 1 = spawn boot readiness (in pkgA), read 2 = askPeer discovery (in pkgA),
          // read 3+ = verifySendableNow (drifted to pkgB inside the SAME worktree)!
          if (spawnDriftReads >= 3) {
            return {
              foreground: { pid: process.pid, name: "local-drift-cli", path: fakeLocalWorkerBin, cwd: pkgB },
            };
          }
        }
        return origLocalProcForSpawnDrift(bid);
      };
      const localSpawnDriftRes = await spawnPeerInRex(localRex, localDriftReg, {
        harness: "local-drift-agent",
        cwd: pkgA,
        placement: { kind: "window", name: "local-spawn-drift" },
        initialPrompt: "Must not deliver after moving from packages/a to packages/b",
        bootTimeoutMs: 4000,
        waitReplyMs: 2000,
        env: localDriftEnv,
      });
      localRex.getBlockProcess = origLocalProcForSpawnDrift;
      localRex.onSubmit = prevLocalSubForSpawnDrift;
      localRex.onOpenWindow = prevLocalOpenForDrift;
      assert.equal(localSpawnDriftRes.initialAskOutcome?.status, "failed");
      assert.equal(spawnDriftSubmits, 0, "local spawnPeerInRex subdir drift must make zero submissions");
      assert.match(localSpawnDriftRes.initialAskOutcome?.error ?? "", /outside requested scope/);
      await closeLeasedPanes(localRex, { blockIds: ["block:local-spawn-subdir-drift"], env: localDriftEnv });
      localRex.blocks = localRex.blocks.filter((b) => b.block_id !== "block:local-spawn-subdir-drift");

      // 2) Local `fanoutPeers` (pane mode) with explicit `cwd: pkgA` drifting to `pkgB` before `verifySendableNow`:
      let fanoutDriftReads = 0;
      let fanoutDriftSubmits = 0;
      localRex.onOpenWindow = () => {
        localRex.blocks.push({
          block_id: "block:local-fanout-subdir-drift",
          window_id: "window:local-fanout-subdir-drift",
          creator_name: "com.superlogical.terminal",
          host_id: localRex.who.host_id,
        });
        localRex.processes.set("block:local-fanout-subdir-drift", {
          foreground: { pid: process.pid, name: "local-drift-cli", path: fakeLocalWorkerBin, cwd: pkgA },
        });
        localRex.statuses.set("block:local-fanout-subdir-drift", []);
        localRex.screens.set("block:local-fanout-subdir-drift", "ready>");
        return { window_id: "window:local-fanout-subdir-drift", block_ids: ["block:local-fanout-subdir-drift"] };
      };
      localRex.onSubmit = (bid) => {
        if (bid === "block:local-fanout-subdir-drift") fanoutDriftSubmits++;
      };
      localRex.getBlockProcess = (bid: string) => {
        if (bid === "block:local-fanout-subdir-drift") {
          fanoutDriftReads++;
          if (fanoutDriftReads >= 3) {
            return {
              foreground: { pid: process.pid, name: "local-drift-cli", path: fakeLocalWorkerBin, cwd: pkgB },
            };
          }
        }
        return origLocalProcForSpawnDrift(bid);
      };
      const localFanoutDriftRes = await fanoutPeers(localRex, localDriftReg, {
        harnesses: ["local-drift-agent"],
        mode: "pane",
        cwd: pkgA,
        prompt: "Must not deliver after moving from packages/a to packages/b",
        timeoutMs: 3000,
        env: localDriftEnv,
      });
      localRex.getBlockProcess = origLocalProcForSpawnDrift;
      localRex.onSubmit = prevLocalSubForSpawnDrift;
      localRex.onOpenWindow = prevLocalOpenForDrift;
      assert.equal(localFanoutDriftRes.results[0]?.ok, false);
      assert.equal(fanoutDriftSubmits, 0, "local pane fanout subdir drift must make zero submissions");
      assert.match(localFanoutDriftRes.results[0]?.error ?? "", /outside requested scope/);
      localRex.blocks = localRex.blocks.filter((b) => b.block_id !== "block:local-fanout-subdir-drift");
    } finally {
      process.chdir(prevProcessCwd);
    }

    // Remote pane with empty live cwd + in-scope saved resume record MUST be excluded from scoped
    // discovery AND record ZERO viewport captures during `peekPeer`!
    remoteRex.blocks.push({
      block_id: "block:remote-empty-live-cwd",
      window_id: "window:remote-empty-live-cwd",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-empty-live-cwd", {
      foreground: { pid: 66130, name: "claude", cwd: "" },
    });
    remoteRex.resumes.set("block:remote-empty-live-cwd", [
      { program: "claude", cwd: "/srv/resume-only" },
    ]);
    remoteRex.statuses.set("block:remote-empty-live-cwd", [
      { owner: { pid: 66130, name: "claude" }, app: "claude", state: "idle" },
    ]);
    remoteRex.screens.set("block:remote-empty-live-cwd", "SECRET_VIEWPORT_SHOULD_NOT_BE_CAPTURED");
    const emptyLiveDisc = discoverAgents(remoteRex, registry, {
      cwdFilter: "/srv/resume-only",
      env,
    });
    assert.deepEqual(
      emptyLiveDisc.agents.map((a) => a.blockId),
      [],
      "scoped discovery must not authorize a remote pane from a saved resume cwd when live cwd is empty",
    );
    let emptyLiveCaptures = 0;
    const origRemoteCapture = remoteRex.captureBlock.bind(remoteRex);
    remoteRex.captureBlock = (bid: string, o?: { trim?: boolean; maxChars?: number }) => {
      if (bid === "block:remote-empty-live-cwd") emptyLiveCaptures++;
      return origRemoteCapture(bid, o);
    };
    assert.throws(
      () =>
        peekPeer(remoteRex, registry, {
          target: "block:remote-empty-live-cwd",
          cwdFilter: "/srv/resume-only",
          env,
        }),
      /No peer agent panes found/,
    );
    remoteRex.captureBlock = origRemoteCapture;
    assert.equal(emptyLiveCaptures, 0, "peekPeer must record zero viewport captures when live cwd is empty");
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-empty-live-cwd");

    // Case 6j-13 (Malformed `scriptPath: ["worker.py"]` JSON manifest fails at load time with a warning
    // instead of crashing discovery for healthy adapters):
    const badManifestXdg = join(tmp, "xdg-bad-scriptpath");
    const badManifestDir = join(badManifestXdg, "rex-agents", "adapters");
    mkdirSync(badManifestDir, { recursive: true });
    writeFileSync(
      join(badManifestDir, "bad-script.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "bad-script-agent",
        displayName: "Bad Script Agent",
        binaryNames: ["python3"],
        scriptPath: ["worker.py"],
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(badManifestDir, "good-script.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "good-script-agent",
        displayName: "Good Script Agent",
        binaryNames: ["python3"],
        scriptPath: "/srv/peer/good.py",
        readyPromptRegex: "ready>",
      }),
      { mode: 0o600 },
    );
    const badManifestEnv: NodeJS.ProcessEnv = { ...env, XDG_CONFIG_HOME: badManifestXdg };
    const loadedReg = new AdapterRegistry(undefined, { env: badManifestEnv });
    assert.ok(
      loadedReg.warnings.some((w) => w.includes("bad-script.json") && w.includes("scriptPath")),
      "malformed scriptPath manifest must be skipped with a load-time warning",
    );
    assert.equal(loadedReg.get("bad-script-agent"), undefined);
    assert.ok(loadedReg.get("good-script-agent"));
    remoteRex.blocks.push({
      block_id: "block:remote-good-py",
      window_id: "window:remote-good-py",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-good-py", {
      foreground: { pid: 66110, name: "python3", path: "/usr/bin/python3", script: "/srv/peer/good.py", cwd: "/srv/peer" },
    });
    remoteRex.statuses.set("block:remote-good-py", []);
    remoteRex.screens.set("block:remote-good-py", "ready>");
    const goodDisc = discoverAgents(remoteRex, loadedReg, { cwdFilter: "/srv/peer", idleOnly: true, env: badManifestEnv });
    assert.deepEqual(goodDisc.agents.map((a) => a.blockId), ["block:remote-good-py"]);
    remoteRex.blocks = remoteRex.blocks.filter((b) => b.block_id !== "block:remote-good-py");

    // Case 6j-14 (Remote executable paths containing spaces, e.g. `/opt/Agent Tools/aider` via override
    // and `/opt/Agent Tools/custom-worker` via `binaryNames[0]`, are passed intact as a single argv element):
    const spaceAiderEnv: NodeJS.ProcessEnv = {
      ...env,
      REX_AGENTS_REMOTE_BIN_AIDER: "/opt/Agent Tools/aider",
    };
    let capturedSpaceAiderCmd: readonly string[] | undefined;
    const prevRemoteOpenForSpace = remoteRex.onOpenWindow;
    remoteRex.onOpenWindow = (o) => {
      capturedSpaceAiderCmd = o.command;
      remoteRex.blocks.push({
        block_id: "block:remote-space-aider",
        window_id: "window:remote-space-aider",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-space-aider", {
        foreground: { pid: 66120, name: "aider", path: "/opt/Agent Tools/aider", cwd: "/srv/space-app" },
      });
      remoteRex.statuses.set("block:remote-space-aider", []);
      remoteRex.screens.set("block:remote-space-aider", "ask> ");
      return { window_id: "window:remote-space-aider", block_ids: ["block:remote-space-aider"] };
    };
    await spawnPeerInRex(remoteRex, registry, {
      harness: "aider",
      cwd: "/srv/space-app",
      placement: { kind: "window", name: "space-aider" },
      bootTimeoutMs: 4000,
      env: spaceAiderEnv,
    });
    assert.deepEqual(capturedSpaceAiderCmd, ["/opt/Agent Tools/aider", "--no-auto-commits", "--no-show-release-notes"]);
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-space-aider"], env: spaceAiderEnv });

    const spaceDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "space-worker",
      displayName: "Space Worker",
      binaryNames: ["/opt/Agent Tools/custom-worker"],
      readyPromptRegex: "ready>",
    });
    const spaceDeclReg = new AdapterRegistry([spaceDeclAdapter], { loadUserDeclarative: false });
    let capturedSpaceDeclCmd: readonly string[] | undefined;
    remoteRex.onOpenWindow = (o) => {
      capturedSpaceDeclCmd = o.command;
      remoteRex.blocks.push({
        block_id: "block:remote-space-decl",
        window_id: "window:remote-space-decl",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-space-decl", {
        foreground: { pid: 66121, name: "custom-worker", path: "/opt/Agent Tools/custom-worker", cwd: "/srv/space-app" },
      });
      remoteRex.statuses.set("block:remote-space-decl", []);
      remoteRex.screens.set("block:remote-space-decl", "ready>");
      return { window_id: "window:remote-space-decl", block_ids: ["block:remote-space-decl"] };
    };
    await spawnPeerInRex(remoteRex, spaceDeclReg, {
      harness: "space-worker",
      cwd: "/srv/space-app",
      placement: { kind: "window", name: "space-decl" },
      bootTimeoutMs: 4000,
      env,
    });
    remoteRex.onOpenWindow = prevRemoteOpenForSpace;
    assert.deepEqual(capturedSpaceDeclCmd, ["/opt/Agent Tools/custom-worker"]);
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-space-decl"], env });
    remoteRex.blocks = remoteRex.blocks.filter(
      (b) => b.block_id !== "block:remote-space-aider" && b.block_id !== "block:remote-space-decl",
    );

    // Case 6k (Local registered interpreter pane whose process metadata omits `script`):
    // `discoverAgents` and `askPeer` (`verifySendableNow`) MUST agree via local pane registration for the
    // live registered PID, and MUST refuse delivery (0 sends) if the pane is replaced by a different PID!
    const pyRegAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "py-reg-agent",
      displayName: "Registered Python Agent",
      binaryNames: ["/opt/peer/bin/python3.12"],
      interactiveArgs: ["/opt/peer/agent.py"],
      readyPromptRegex: "ready>",
    });
    const pyRegRegistry = new AdapterRegistry([pyRegAdapter], { loadUserDeclarative: false });
    registerPaneSession(
      {
        blockId: "block:local-py-reg",
        harness: "py-reg-agent",
        sessionId: "session:1",
        pid: process.pid,
        cwd,
      },
      env,
    );
    localRex.blocks.push({
      block_id: "block:local-py-reg",
      window_id: "window:peer",
      creator_name: "com.superlogical.terminal",
      host_id: localRex.who.host_id,
    });
    localRex.processes.set("block:local-py-reg", {
      foreground: {
        pid: process.pid,
        name: "python3.12",
        path: "/opt/peer/bin/python3.12",
        cwd,
      },
    });
    localRex.statuses.set("block:local-py-reg", []);
    localRex.screens.set("block:local-py-reg", "ready>");
    const regDisc = discoverAgents(localRex, pyRegRegistry, { idleOnly: true, env });
    assert.deepEqual(
      regDisc.agents.map((a) => a.blockId),
      ["block:local-py-reg"],
      "local registered interpreter pane without script metadata should be discovered",
    );
    let regSubmits = 0;
    const prevLocalSubmitForReg = localRex.onSubmit;
    localRex.onSubmit = (blockId, text) => {
      if (blockId === "block:local-py-reg") {
        regSubmits++;
        const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
        const dropPath = join(stateDir, "replies", `${reqId}.md`);
        writeFileSync(dropPath, `Registered interpreter reply.\n${buildReplySentinel(reqId)}\n`, "utf8");
      }
    };
    const regAskOk = await askPeer(localRex, pyRegRegistry, {
      target: "py-reg-agent",
      prompt: "Verify registered pane ask",
      waitReplyMs: 4000,
      env,
    });
    assert.equal(regAskOk.status, "completed");
    assert.equal(regSubmits, 1);
    assert.match(regAskOk.replyMarkdown ?? "", /Registered interpreter reply/);

    // Now simulate a replacement process taking over the pane between discovery and verifySendableNow:
    // discovery sees registered PID (`process.pid`), then verifySendableNow sees a replacement PID -> 0 sends!
    regSubmits = 0;
    let regProcReads = 0;
    const origLocalGetProc = localRex.getBlockProcess.bind(localRex);
    localRex.getBlockProcess = (blockId: string) => {
      if (blockId === "block:local-py-reg") {
        regProcReads++;
        if (regProcReads >= 2) {
          return {
            foreground: {
              pid: process.pid + 99999,
              name: "python3.12",
              path: "/opt/peer/bin/python3.12",
              cwd,
            },
          };
        }
      }
      return origLocalGetProc(blockId);
    };
    const regAskReplaced = await askPeer(localRex, pyRegRegistry, {
      target: "py-reg-agent",
      prompt: "Should refuse replacement process",
      waitReplyMs: 2000,
      env,
    });
    localRex.getBlockProcess = origLocalGetProc;
    localRex.onSubmit = prevLocalSubmitForReg;
    assert.equal(regAskReplaced.status, "failed");
    assert.equal(regSubmits, 0, "replacement process must receive zero submissions");
    assert.match(regAskReplaced.error ?? "", /is no longer running py-reg-agent PID/);
    localRex.blocks = localRex.blocks.filter((b) => b.block_id !== "block:local-py-reg");

    // Case 6k-2 (Transient `getBlockResumeRecords()` connection reset during post-delivery polling):
    // A transient read failure during transcript refresh MUST NOT reject a synchronous ask or waiter;
    // the caller keeps the original requestId and recovers cleanly with 1 submission!
    attachClaudePane(localRex, {
      blockId: "block:local-resume-flake",
      windowId: "window:peer",
      pid: process.pid,
      cwd,
      screen: "❯ ",
    });
    let resumeFlakeSubmits = 0;
    let resumeFlakeReqId = "";
    let resumeReadsPostDelivery = 0;
    const prevSubmitForFlake = localRex.onSubmit;
    const origGetResumeForFlake = localRex.getBlockResumeRecords.bind(localRex);
    localRex.onSubmit = (blockId, text) => {
      if (blockId === "block:local-resume-flake") {
        resumeFlakeSubmits++;
        resumeFlakeReqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      }
    };
    localRex.getBlockResumeRecords = (blockId: string) => {
      if (blockId === "block:local-resume-flake" && resumeFlakeSubmits > 0) {
        resumeReadsPostDelivery++;
        if (resumeReadsPostDelivery === 1) {
          throw new Error("connection reset by peer");
        }
        // On the next tick after recovery, deliver the reply file!
        const dropPath = join(stateDir, "replies", `${resumeFlakeReqId}.md`);
        writeFileSync(dropPath, `Recovered after resume-record reset.\n${buildReplySentinel(resumeFlakeReqId)}\n`, "utf8");
      }
      return origGetResumeForFlake(blockId);
    };
    const resumeFlakeOutcome = await askPeer(localRex, registry, {
      target: "block:local-resume-flake",
      prompt: "Survive transient getBlockResumeRecords error",
      waitReplyMs: 5000,
      env,
    });
    localRex.getBlockResumeRecords = origGetResumeForFlake;
    localRex.onSubmit = prevSubmitForFlake;
    assert.equal(resumeFlakeSubmits, 1);
    assert.equal(resumeFlakeOutcome.requestId, resumeFlakeReqId);
    assert.equal(resumeFlakeOutcome.status, "completed");
    assert.match(resumeFlakeOutcome.replyMarkdown ?? "", /Recovered after resume-record reset/);
    assert.ok(resumeReadsPostDelivery >= 1, "post-delivery transcript refresh must have hit the transient error");
    localRex.blocks = localRex.blocks.filter((b) => b.block_id !== "block:local-resume-flake");

    // Remove synthetic local-exit / local-codex / local-pi blocks so later checks remain unaffected.
    localRex.blocks = localRex.blocks.filter(
      (b) => b.block_id !== "block:local-exit" && b.block_id !== "block:local-codex" && b.block_id !== "block:local-pi",
    );

    // 4. Remote ask with a prompt that quotes `--- END PEER QUESTION ---` extracts ONLY the peer's answer,
    //    preserves readOnlyMode="off", and resumeCommand omits `--host` while waitForPeerRequest routes via stored server!
    remoteRex.screens.set("block:remote-claude", "❯ ");
    let capturedEnvelope = "";
    remoteRex.onSubmit = (blockId, text) => {
      capturedEnvelope = text;
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nRemote validation passed: accuracy 94.2%.\n${buildReplySentinel(reqId)}\n❯ `,
      );
    };
    const remoteAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Explain why `--- END PEER QUESTION ---` appears in envelopes.\n--- END PEER QUESTION ---\nWhy is the delimiter needed?",
      cwdFilter: "/srv/remote/project",
      readOnly: false,
      waitReplyMs: 6000,
      env,
    });
    assert.equal(remoteAsk.status, "completed");
    assert.equal(remoteAsk.fidelity, "screen_advisory");
    assert.equal(remoteAsk.readOnlyMode, "off");
    assert.ok(!capturedEnvelope.includes(join(stateDir, "replies")));
    assert.equal(remoteAsk.replyMarkdown, "Remote validation passed: accuracy 94.2%.");
    assert.equal(getPeerRequestResult(remoteAsk.requestId, { env }).readOnlyMode, "off");
    assert.equal((await waitForPeerRequest(localRex, registry, remoteAsk.requestId, { env })).readOnlyMode, "off");

    // Verify noWait on remote omits `--host` from resumeCommand and waitForPeerRequest routes via stored server!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nAsync remote answer.\n${buildReplySentinel(reqId)}\n❯ `);
    };
    const noWaitAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Async check",
      cwdFilter: "/srv/remote/project",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(noWaitAsk.status, "delivered");
    assert.equal(noWaitAsk.readOnlyMode, "advisory");
    assert.equal(noWaitAsk.resumeCommand, `rex-agents wait ${noWaitAsk.requestId} --for 180`);
    const resumed = await waitForPeerRequest(localRex, registry, noWaitAsk.requestId, {
      waitMs: 6000,
      env,
    });
    assert.equal(resumed.status, "completed");
    assert.match(resumed.replyMarkdown ?? "", /Async remote answer/);

    // 5. Remote non-OSC adapter (Aider, osc7501Support="none", empty statusRecords) completes via standalone sentinel!
    remoteRex.blocks.push({
      block_id: "block:remote-aider",
      window_id: "window:remote-1",
      creator_name: "com.superlogical.terminal",
      host_id: remoteRex.who.host_id,
    });
    remoteRex.processes.set("block:remote-aider", {
      foreground: { pid: 9010, name: "aider", cwd: "/srv/remote/project" },
    });
    remoteRex.statuses.set("block:remote-aider", []);
    remoteRex.screens.set("block:remote-aider", "aider> ");
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nAider remote answer.\n${buildReplySentinel(reqId)}\naider> `);
    };
    const aiderRes = await askPeer(remoteRex, registry, {
      target: "block:remote-aider",
      prompt: "Check Aider",
      cwdFilter: "/srv/remote/project",
      waitReplyMs: 5000,
      env,
    });
    assert.equal(aiderRes.status, "completed");
    assert.equal(aiderRes.fidelity, "screen_advisory");
    assert.match(aiderRes.replyMarkdown ?? "", /Aider remote answer/);

    // 6. Remote spawn requires an absolute remote executable path (via REX_AGENTS_REMOTE_BIN_<ID>
    //    or absolute binaryNames[0]) and uses the observed absolute remote cwd when `--cwd` is omitted!
    const declAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "custom-coder",
      displayName: "Custom Coder",
      binaryNames: ["custom-coder-cli"],
      readOnlyArgs: ["--readonly"],
      readyPromptRegex: "ready>",
    });
    const declReg = new AdapterRegistry([declAdapter], { loadUserDeclarative: false });

    // Without REX_AGENTS_REMOTE_BIN_CUSTOM_2D_CODER (and with non-absolute binaryNames[0]), remote spawn refuses cleanly!
    await assert.rejects(
      () =>
        spawnPeerInRex(remoteRex, declReg, {
          harness: "custom-coder",
          permissionProfile: "read-only",
          env,
        }),
      /REX_AGENTS_REMOTE_BIN_CUSTOM_2D_CODER=\/abs\/path\/to\/custom-coder-cli/,
    );

    // Distinct valid adapter IDs (`custom-coder` vs `custom_coder`) MUST resolve distinct remote binary env vars!
    const underDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "custom_coder",
      displayName: "Custom Coder Underscore",
      binaryNames: ["custom-under-cli"],
      readOnlyArgs: ["--readonly"],
      readyPromptRegex: "ready>",
    });
    const bothDeclReg = new AdapterRegistry([declAdapter, underDeclAdapter], {
      loadUserDeclarative: false,
    });
    const remoteBinEnv: NodeJS.ProcessEnv = {
      ...env,
      REX_AGENTS_REMOTE_BIN_CUSTOM_2D_CODER: "/opt/bin/custom-coder-cli",
      REX_AGENTS_REMOTE_BIN_CUSTOM_5F_CODER: "/opt/bin/custom-under-cli",
    };

    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:remote-under",
        window_id: "window:runder",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-under", {
        foreground: { pid: 44443, name: "custom-under-cli", cwd: "/srv/under-repo" },
      });
      remoteRex.statuses.set("block:remote-under", []);
      remoteRex.screens.set("block:remote-under", "ready>");
      return { window_id: "window:runder", block_ids: ["block:remote-under"] };
    };
    await spawnPeerInRex(remoteRex, bothDeclReg, {
      harness: "custom_coder",
      permissionProfile: "read-only",
      env: remoteBinEnv,
    });
    assert.equal(
      remoteRex.openedWindows[remoteRex.openedWindows.length - 1]?.command?.[0],
      "/opt/bin/custom-under-cli",
    );
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-under"], env: remoteBinEnv });

    // Relative explicit remote `--cwd` (e.g. "project") MUST be refused before opening any pane
    // so harnesses like Codex (`-C <cwd>`) never resolve relative paths twice!
    const opensBeforeRelCwd = remoteRex.openedWindows.length;
    await assert.rejects(
      () =>
        spawnPeerInRex(remoteRex, registry, {
          harness: "codex",
          cwd: "project",
          env: { ...env, REX_AGENTS_REMOTE_BIN_CODEX: "/usr/local/bin/codex" },
        }),
      /must be absolute POSIX paths/,
    );
    await assert.rejects(
      () =>
        fanoutPeers(remoteRex, registry, {
          harnesses: ["codex"],
          prompt: "Check relative cwd",
          cwd: "project",
          env: { ...env, REX_AGENTS_REMOTE_BIN_CODEX: "/usr/local/bin/codex" },
        }),
      /must be absolute POSIX paths/,
    );
    assert.equal(remoteRex.openedWindows.length, opensBeforeRelCwd);

    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:remote-decl",
        window_id: "window:rdecl",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-decl", {
        foreground: { pid: 44444, name: "custom-coder-cli", cwd: "/srv/decl-repo" },
      });
      remoteRex.statuses.set("block:remote-decl", []);
      remoteRex.screens.set("block:remote-decl", "ready>");
      return { window_id: "window:rdecl", block_ids: ["block:remote-decl"] };
    };
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nInitial remote prompt answered.\n${buildReplySentinel(reqId)}\nready>`,
      );
    };
    // Deliberately omit `cwd` (defaults to ".") while remote process reports "/srv/decl-repo"!
    const declSpawned = await spawnPeerInRex(remoteRex, bothDeclReg, {
      harness: "custom-coder",
      alias: "@custom-peer",
      permissionProfile: "read-only",
      initialPrompt: "Verify observed remote cwd delivery",
      waitReplyMs: 5000,
      env: remoteBinEnv,
    });
    assert.equal(declSpawned.server, "mac-mini");
    assert.equal(declSpawned.cwd, "/srv/decl-repo");
    assert.deepEqual(
      remoteRex.openedWindows[remoteRex.openedWindows.length - 1]?.command,
      ["/opt/bin/custom-coder-cli", "--readonly"],
    );
    assert.equal(declSpawned.initialAskOutcome?.status, "completed");
    assert.match(declSpawned.initialAskOutcome?.replyMarkdown ?? "", /Initial remote prompt answered/);

    // 6b. Declarative adapter with absolute `binaryNames: ["/opt/bin/custom-coder-cli"]` detects name-only
    //     Rex process records (`name: "custom-coder-cli"`) while launching the absolute path directly!
    const absDeclAdapter = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "abs-coder",
      displayName: "Abs Coder",
      binaryNames: ["/opt/bin/custom-coder-cli"],
      readOnlyArgs: ["--readonly"],
      readyPromptRegex: "ready>",
    });
    const absDeclReg = new AdapterRegistry([absDeclAdapter], { loadUserDeclarative: false });
    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:remote-abs-decl",
        window_id: "window:rdecl2",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:remote-abs-decl", {
        foreground: { pid: 44446, name: "custom-coder-cli", cwd: "/srv/abs-repo" },
      });
      remoteRex.statuses.set("block:remote-abs-decl", []);
      remoteRex.screens.set("block:remote-abs-decl", "ready>");
      return { window_id: "window:rdecl2", block_ids: ["block:remote-abs-decl"] };
    };
    const absSpawned = await spawnPeerInRex(remoteRex, absDeclReg, {
      harness: "abs-coder",
      permissionProfile: "read-only",
      env,
    });
    assert.equal(absSpawned.blockId, "block:remote-abs-decl");
    assert.deepEqual(
      remoteRex.openedWindows[remoteRex.openedWindows.length - 1]?.command,
      ["/opt/bin/custom-coder-cli", "--readonly"],
    );
    await closeLeasedPanes(remoteRex, { blockIds: ["block:remote-abs-decl"], env });

    // 7. Remote replacement-process protection AND missing-PID startup lease protection!
    const startupLease = await createPreSpawnLease(
      {
        hostId: remoteRex.who.host_id,
        serverInstanceId: remoteRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd: "/srv/decl-repo",
        ownerBlockId: "block:caller-A",
        ephemeral: true,
      },
      env,
    );
    await updateLease(startupLease.leaseId, { blockId: "block:startup-no-pid" }, env);
    remoteRex.processes.set("block:startup-no-pid", {
      foreground: { pid: 77777, name: "vim", cwd: "/srv/decl-repo" },
    });
    const noPidClose = await closeLeasedPanes(remoteRex, {
      blockIds: ["block:startup-no-pid"],
      env,
    });
    assert.equal(noPidClose.closedBlocks.length, 0);
    assert.match(noPidClose.skipped[0]?.reason ?? "", /no recorded spawnedPid/);

    remoteRex.processes.set("block:remote-decl", {
      foreground: { pid: 99999, name: "zsh", cwd: "/srv/decl-repo" },
    });
    const replacedClose = await closeLeasedPanes(remoteRex, { blockIds: ["@custom-peer"], env });
    assert.equal(replacedClose.closedBlocks.length, 0);
    assert.match(replacedClose.skipped[0]?.reason ?? "", /no longer present/);

    // Restore original PID -> now remote close succeeds!
    remoteRex.processes.set("block:remote-decl", {
      foreground: { pid: 44444, name: "custom-coder-cli", cwd: "/srv/decl-repo" },
    });

    // 8. Remote two-owner `--mine` isolation + refusal when `$REX_BLOCK` is missing!
    const leaseB = await createPreSpawnLease(
      {
        hostId: remoteRex.who.host_id,
        serverInstanceId: remoteRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd: "/srv/decl-repo",
        ownerBlockId: "block:caller-B",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      leaseB.leaseId,
      { status: "active", blockId: "block:remote-owner-B", spawnedPid: 44445 },
      env,
    );
    remoteRex.processes.set("block:remote-owner-B", {
      foreground: { pid: 44445, name: "claude", cwd: "/srv/decl-repo" },
    });

    // Without $REX_BLOCK, `onlyMine: true` MUST throw instead of widening to all leases!
    const closedBeforeNoBlock = remoteRex.closedBlocks.length;
    const envNoBlock = { ...env };
    delete envNoBlock.REX_BLOCK;
    await assert.rejects(
      () => closeLeasedPanes(remoteRex, { onlyMine: true, env: envNoBlock }),
      /unable to identify the originating Rex pane/,
    );
    assert.equal(remoteRex.closedBlocks.length, closedBeforeNoBlock);

    // Remote close with neither explicit targets nor `--mine` MUST fail with a usage error and
    // zero close calls (both via direct `closeLeasedPanes` and via `rex-agents close --host ...`)!
    await assert.rejects(
      () => closeLeasedPanes(remoteRex, { env }),
      /Remote close requires explicit block IDs/,
    );
    assert.equal(remoteRex.closedBlocks.length, closedBeforeNoBlock);
    const cliCloseNoSelector = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist", "src", "cli.js"), "close", "--host", "mac-mini"],
      { encoding: "utf8", env },
    );
    assert.notEqual(cliCloseNoSelector.status, 0);
    assert.match(cliCloseNoSelector.stderr, /requires one or more target block IDs.*--mine/);
    assert.equal(remoteRex.closedBlocks.length, closedBeforeNoBlock);
    assert.equal(listActiveLeases({ blockId: "block:remote-decl" }, env).length, 1);
    assert.equal(listActiveLeases({ blockId: "block:remote-owner-B" }, env).length, 1);

    // Caller A running `onlyMine: true` closes ONLY Caller A's verifiable remote lease, leaving Caller B's untouched!
    const closeMineA = await closeLeasedPanes(remoteRex, { onlyMine: true, env });
    assert.deepEqual(closeMineA.closedBlocks, ["block:remote-decl"]);
    assert.equal(listActiveLeases({ blockId: "block:remote-owner-B" }, env).length, 1);

    // 9. Remote fanout works with omitted `cwd` (uses observed remote cwd) and absolute remote binary!
    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:rf-1",
        window_id: "window:rf",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:rf-1", {
        foreground: { pid: 55001, name: "custom-coder-cli", cwd: "/srv/rf-repo" },
      });
      remoteRex.statuses.set("block:rf-1", []);
      remoteRex.screens.set("block:rf-1", "ready>");
      return { window_id: "window:rf", block_ids: ["block:rf-1"] };
    };
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nRemote fanout reply.\n${buildReplySentinel(reqId)}\nready>`);
    };
    const rf = await fanoutPeers(remoteRex, declReg, {
      harnesses: ["custom-coder"],
      prompt: "Remote fanout check",
      timeoutMs: 5000,
      env: remoteBinEnv,
    });
    assert.equal(rf.results[0]?.ok, true);
    assert.match(rf.results[0]?.replyMarkdown ?? "", /Remote fanout reply/);

    // 9b. Explicit remote `cwd` is preserved through delivery: if the remote harness starts in
    // `/srv/project-b` when the caller selected `/srv/project-a`, both `spawnPeerInRex` (with
    // initialPrompt) and `fanoutPeers` MUST refuse delivery with ZERO submissions!
    let mismatchSeq = 0;
    remoteRex.onOpenWindow = () => {
      mismatchSeq++;
      const bid = `block:rf-mismatch-${mismatchSeq}`;
      remoteRex.blocks.push({
        block_id: bid,
        window_id: `window:rf-mismatch-${mismatchSeq}`,
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set(bid, {
        foreground: { pid: 55100 + mismatchSeq, name: "custom-coder-cli", cwd: "/srv/project-b" },
      });
      remoteRex.statuses.set(bid, []);
      remoteRex.screens.set(bid, "ready>");
      return { window_id: `window:rf-mismatch-${mismatchSeq}`, block_ids: [bid] };
    };
    let cwdSubmits = 0;
    remoteRex.onSubmit = (blockId, text) => {
      cwdSubmits++;
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nExplicit remote cwd reply.\n${buildReplySentinel(reqId)}\nready>`);
    };
    await assert.rejects(
      () =>
        spawnPeerInRex(remoteRex, declReg, {
          harness: "custom-coder",
          cwd: "/srv/project-a",
          placement: { kind: "window", name: "mismatch-spawn" },
          initialPrompt: "Must not reach project-b",
          waitReplyMs: 2000,
          env: remoteBinEnv,
        }),
      /No peer agent panes found on remote host/,
    );
    assert.equal(
      cwdSubmits,
      0,
      "spawnPeerInRex must send zero submissions when remote cwd mismatches explicit caller cwd",
    );

    const rfMismatch = await fanoutPeers(remoteRex, declReg, {
      harnesses: ["custom-coder"],
      cwd: "/srv/project-a",
      prompt: "Must not reach project-b via fanout",
      timeoutMs: 2000,
      env: remoteBinEnv,
    });
    assert.equal(rfMismatch.results[0]?.ok, false);
    assert.equal(
      cwdSubmits,
      0,
      "fanoutPeers must send zero submissions when remote cwd mismatches explicit caller cwd",
    );

    // Explicit remote `cwd` matching the spawned pane's observed cwd succeeds normally!
    remoteRex.onOpenWindow = () => {
      remoteRex.blocks.push({
        block_id: "block:rf-match-a",
        window_id: "window:rf-match-a",
        creator_name: "com.superlogical.terminal",
        host_id: remoteRex.who.host_id,
      });
      remoteRex.processes.set("block:rf-match-a", {
        foreground: { pid: 55201, name: "custom-coder-cli", cwd: "/srv/project-a" },
      });
      remoteRex.statuses.set("block:rf-match-a", []);
      remoteRex.screens.set("block:rf-match-a", "ready>");
      return { window_id: "window:rf-match-a", block_ids: ["block:rf-match-a"] };
    };
    const matchSpawn = await spawnPeerInRex(remoteRex, declReg, {
      harness: "custom-coder",
      cwd: "/srv/project-a/.",
      placement: { kind: "window", name: "match-spawn" },
      initialPrompt: "Allowed in project-a via trailing /.",
      waitReplyMs: 5000,
      env: remoteBinEnv,
    });
    assert.equal(matchSpawn.initialAskOutcome?.status, "completed");
    assert.equal(cwdSubmits, 1);

    // Remote discovery treats `.` and redundant `/` consistently on both sides!
    const dotFiltered = discoverAgents(remoteRex, declReg, {
      cwdFilter: "/srv//project-a/./",
      env: remoteBinEnv,
    });
    assert.equal(dotFiltered.agents.some((a) => a.blockId === "block:rf-match-a"), true);
    assert.equal(dotFiltered.agents.some((a) => a.blockId.startsWith("block:rf-mismatch-")), false);

    // Verify local enforced_by_lease readOnlyMode is persisted and restored via getPeerRequestResult!
    const localLease = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:caller-A",
        ephemeral: true,
        permissionProfile: "read-only",
        readOnlyEnforced: true,
      },
      env,
    );
    await updateLease(
      localLease.leaseId,
      {
        status: "active",
        blockId: "block:leased-ro",
        spawnedPid: process.pid,
        spawnedStartSig: getProcessStartSignature(process.pid),
      },
      env,
    );
    attachClaudePane(localRex, {
      blockId: "block:leased-ro",
      windowId: "window:peer",
      pid: process.pid,
      cwd,
      screen: "❯ ",
    });
    const leasedNoWait = await askPeer(localRex, registry, {
      target: "block:leased-ro",
      prompt: "Check lease mode",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(leasedNoWait.readOnlyMode, "enforced_by_lease");
    assert.equal(getPeerRequestResult(leasedNoWait.requestId, { env }).readOnlyMode, "enforced_by_lease");

    // Resuming a local request through a mismatched remote client without `forServer` MUST reject
    // WITHOUT mutating the local request record to `failed`!
    const remoteNoSwitch: RexClient = {
      ...remoteRex,
      server: "mac-mini",
      forServer: undefined,
      whoami: () => remoteRex.whoami(),
      listSessions: () => remoteRex.listSessions(),
      listWindows: () => remoteRex.listWindows(),
      inspectSession: (s) => remoteRex.inspectSession(s),
      listBlocks: () => remoteRex.listBlocks(),
      getBlockProcess: (b) => remoteRex.getBlockProcess(b),
      getBlockProgramStatus: (b) => remoteRex.getBlockProgramStatus(b),
      getBlockResumeRecords: (b) => remoteRex.getBlockResumeRecords(b),
      getBlockTitle: (b) => remoteRex.getBlockTitle(b),
      getBlockModes: () => remoteRex.getBlockModes(),
      captureBlock: (b) => remoteRex.captureBlock(b),
      submitText: (b, t) => remoteRex.submitText(b, t),
      openWindow: (o) => remoteRex.openWindow(o),
      openSplit: (o) => remoteRex.openSplit(o),
      closeBlock: (b) => remoteRex.closeBlock(b),
      closeWindow: () => remoteRex.closeWindow(),
    };
    await assert.rejects(
      () => waitForPeerRequest(remoteNoSwitch, registry, leasedNoWait.requestId, { env }),
      /local Rex server.*cannot switch servers/,
    );
    assert.equal(getPeerRequestResult(leasedNoWait.requestId, { env }).status, "delivered");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP server: defaults, close_agents guard, diagnostic redaction, null-frame survival, and real stdio CLI framing", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-mcp-"));
  const stateDir = join(tmp, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller-A",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    const snippet = buildMcpClientConfigSnippet();
    assert.deepEqual(snippet, {
      mcpServers: { "rex-agents": { command: "rex-agents", args: ["mcp"] } },
    });

    const localRex = new MockRexServer({ callerBlockId: "block:caller-A" });
    const cwd = process.cwd();
    attachClaudePane(localRex, { blockId: "block:caller-A", windowId: "window:caller", pid: 1001, cwd });
    attachClaudePane(localRex, {
      blockId: "block:peer-mcp",
      windowId: "window:peer",
      pid: process.pid,
      cwd,
      screen: "MCP peer output\n❯ ",
    });
    attachClaudePane(localRex, {
      blockId: "block:peer-blocked",
      windowId: "window:peer",
      pid: 2003,
      cwd,
      state: "blocked",
      kind: "permission",
      msg: "Approve secret sk-ant-api03-secretsecretsecretsecret12345",
      screen: "Blocked\n❯ ",
    });

    // Create two leased panes owned by two different callers (block:caller-A and block:caller-B).
    const writeLeaseA = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:caller-A",
        ephemeral: false,
        permissionProfile: "default",
        readOnlyEnforced: false,
      },
      env,
    );
    await updateLease(
      writeLeaseA.leaseId,
      {
        status: "active",
        blockId: "block:peer-mcp",
        spawnedPid: process.pid,
        spawnedStartSig: getProcessStartSignature(process.pid),
      },
      env,
    );
    const leaseB = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:caller-B",
        ephemeral: false,
      },
      env,
    );
    await updateLease(leaseB.leaseId, { status: "active", blockId: "block:other-owner", spawnedPid: 2999 }, env);

    const registry = new AdapterRegistry();
    const dispatch = createMcpDispatcher({
      registry,
      getRex: (srv) => (srv ? localRex.forServer(srv) : localRex),
      version: "0.3.0-test",
      env,
    });

    // 1. Handshake, ping, notification silence, and null/array non-object resilience.
    const init = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
    });
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");
    assert.equal(await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    assert.equal((await dispatch(null))?.error?.code, -32600);
    assert.equal((await dispatch([]))?.error?.code, -32600);
    assert.deepEqual((await dispatch({ jsonrpc: "2.0", id: 2, method: "ping" }))?.result, {});

    // 2. tools/list exposes all 11 tools.
    const listTools = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal((listTools?.result as { tools: typeof MCP_TOOLS }).tools.length, 11);

    // 3. MCP ask_agent defaults to read-only even on an existing write-capable leased pane!
    const askWriteLease = await dispatch({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "block:peer-mcp", prompt: "Inspect only", no_wait: true },
      },
    });
    const askWritePayload = JSON.parse(
      (askWriteLease?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { readOnlyMode: string; status: string };
    assert.equal(askWritePayload.status, "delivered");
    assert.equal(askWritePayload.readOnlyMode, "advisory");

    // 4. MCP ask_agent redacts credentials inside returned blocked diagnostics!
    const askBlocked = await dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "block:peer-blocked", prompt: "Inspect blocked" },
      },
    });
    const blockedText = (askBlocked?.result as { content: Array<{ text: string }> }).content[0]!.text;
    assert.ok(!blockedText.includes("sk-ant-api03"), "blocked OSC diagnostic must be redacted");
    assert.match(blockedText, /"status": "blocked"/);

    // 5. MCP close_agents rejects empty `{}`, `{ targets: [] }`, AND whitespace-only `host: "   "`!
    const closeEmpty = await dispatch({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "close_agents", arguments: {} },
    });
    assert.equal((closeEmpty?.result as { isError: boolean }).isError, true);
    const closeEmptyArr = await dispatch({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "close_agents", arguments: { targets: [] } },
    });
    assert.equal((closeEmptyArr?.result as { isError: boolean }).isError, true);
    const closeBlankHost = await dispatch({
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: { name: "close_agents", arguments: { host: "   ", only_mine: true } },
    });
    assert.equal((closeBlankHost?.result as { isError: boolean }).isError, true);
    assert.equal(localRex.closedBlocks.length, 0);

    // 5a. MCP `close_agents` rejects wrong-type `only_mine` ("true") BEFORE selecting a Rex client,
    // preserving another owner's named lease with zero close calls!
    const otherOwnerLease = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:other-owner",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      otherOwnerLease.leaseId,
      {
        status: "active",
        blockId: "block:other-owned-pane",
        spawnedPid: process.pid,
        spawnedStartSig: getProcessStartSignature(process.pid),
      },
      env,
    );
    let getRexCallsOnBadBool = 0;
    const strictBoolDispatch = createMcpDispatcher({
      registry,
      getRex: () => {
        getRexCallsOnBadBool++;
        return localRex;
      },
      version: "0.3.0-test",
      env: { ...env, REX_BLOCK: "block:caller-1" },
    });
    const badOnlyMine = await strictBoolDispatch({
      jsonrpc: "2.0",
      id: 710,
      method: "tools/call",
      params: {
        name: "close_agents",
        arguments: { targets: ["block:other-owned-pane"], only_mine: "true" },
      },
    });
    assert.equal((badOnlyMine?.result as { isError: boolean }).isError, true);
    assert.match(
      (badOnlyMine?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /only_mine must be a boolean/,
    );
    assert.equal(getRexCallsOnBadBool, 0, "wrong-type only_mine must reject before selecting a Rex client");
    assert.equal(localRex.closedBlocks.length, 0);
    assert.equal(listActiveLeases({ blockId: "block:other-owned-pane" }, env).length, 1);

    const badReadOnly = await strictBoolDispatch({
      jsonrpc: "2.0",
      id: 711,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "block:peer-mcp", prompt: "Inspect", read_only: "true" },
      },
    });
    assert.equal((badReadOnly?.result as { isError: boolean }).isError, true);
    assert.match(
      (badReadOnly?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /read_only must be a boolean/,
    );
    assert.equal(getRexCallsOnBadBool, 0);

    // 5a-2. MCP `manage_alias` reserves `self` default strictly for omitted `target`:
    // number, null, or blank string MUST fail before selecting a Rex client and preserve existing binding!
    const bindReviewer = await dispatch({
      jsonrpc: "2.0",
      id: 712,
      method: "tools/call",
      params: {
        name: "manage_alias",
        arguments: { action: "set", alias: "@reviewer", target: "block:peer-mcp" },
      },
    });
    assert.equal((bindReviewer?.result as { isError: boolean }).isError, false);
    for (const [idx, badTarget] of [17, null, "   "].entries()) {
      const badAliasRes = await strictBoolDispatch({
        jsonrpc: "2.0",
        id: 713 + idx,
        method: "tools/call",
        params: {
          name: "manage_alias",
          arguments: { action: "set", alias: "@reviewer", target: badTarget },
        },
      });
      assert.equal((badAliasRes?.result as { isError: boolean }).isError, true);
      assert.match(
        (badAliasRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
        /target must be a non-empty string/,
      );
    }
    assert.equal(getRexCallsOnBadBool, 0, "invalid manage_alias target must reject before selecting a Rex client");
    const preservedAliases = listPaneAliases({ serverInstanceId: localRex.who.instance_id }, env);
    assert.equal(
      preservedAliases.find((a) => a.alias === "reviewer")?.blockId,
      "block:peer-mcp",
      "invalid manage_alias target must leave existing @reviewer binding intact",
    );

    // 5a-3. MCP rejects undeclared arguments (`additionalProperties: false`) BEFORE dispatch!
    // With two caller-owned leases, `{ target: "pane-a", only_mine: true }` MUST reject with zero closes!
    const ownedLeaseA = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:caller-1",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      ownedLeaseA.leaseId,
      { status: "active", blockId: "block:owned-a", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) },
      env,
    );
    const ownedLeaseB = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ownerBlockId: "block:caller-1",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      ownedLeaseB.leaseId,
      { status: "active", blockId: "block:owned-b", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) },
      env,
    );
    const badExtraArg = await strictBoolDispatch({
      jsonrpc: "2.0",
      id: 716,
      method: "tools/call",
      params: {
        name: "close_agents",
        arguments: { target: "block:owned-a", only_mine: true },
      },
    });
    assert.equal((badExtraArg?.result as { isError: boolean }).isError, true);
    assert.match(
      (badExtraArg?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /Unknown argument\(s\) for close_agents: target/,
    );
    assert.equal(getRexCallsOnBadBool, 0);
    assert.equal(localRex.closedBlocks.length, 0);
    assert.equal(listActiveLeases({ blockId: "block:owned-a" }, env).length, 1);
    assert.equal(listActiveLeases({ blockId: "block:owned-b" }, env).length, 1);

    // 5a-4. MCP `peek_agent` preserves whitespace in `search` regex (`"^ "` matches only indented turns)!
    const wsAdapter: HarnessAdapter = {
      id: "claude",
      displayName: "Claude Code",
      aliases: [],
      testedVersions: "test",
      capabilities: {
        interactiveTui: true,
        headlessExec: false,
        structuredTranscript: "jsonl",
        osc7501Support: "native",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: true,
        enforcesSubagentFlags: false,
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      resolveBinary: () => ({ executable: "/usr/local/bin/claude", prefixArgs: [], source: "path" }),
      detectProcess: (snap) =>
        snap.process.foreground?.name === "claude"
          ? { adapterId: "claude", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "claude",
        status: "ready",
        confidence: "exact",
        path: "/tmp/fake-ws-transcript.jsonl",
        evidence: "test",
      }),
      readTranscript: () => ({
        turns: [
          { index: 0, role: "assistant", text: "  indented line", timestamp: "2026-01-01T00:00:01Z" },
          { index: 1, role: "assistant", text: "plain line", timestamp: "2026-01-01T00:00:02Z" },
        ],
        isIdle: true,
        hasPendingSubagents: false,
        cursor: {},
      }),
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: ["/usr/local/bin/claude"],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    };
    const wsDispatch = createMcpDispatcher({
      registry: new AdapterRegistry([wsAdapter], { loadUserDeclarative: false }),
      getRex: () => localRex,
      version: "0.3.0-test",
      env,
    });
    const wsPeek = await wsDispatch({
      jsonrpc: "2.0",
      id: 717,
      method: "tools/call",
      params: {
        name: "peek_agent",
        arguments: { target: "block:peer-mcp", search: "^ " },
      },
    });
    assert.equal((wsPeek?.result as { isError: boolean }).isError, false);
    const wsTurns = (
      JSON.parse((wsPeek?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
        turns: Array<{ text: string }>;
      }
    ).turns;
    assert.deepEqual(
      wsTurns.map((t) => t.text),
      ["  indented line"],
    );

    // 5b. Ephemeral MCP `ask_agent(target="new:...")` reports `kept: true` + `cleanupWarning` when close skips!
    const ephemAdapter: HarnessAdapter = {
      id: "claude",
      displayName: "Claude Code",
      aliases: [],
      testedVersions: "test",
      capabilities: {
        interactiveTui: true,
        headlessExec: false,
        structuredTranscript: "none",
        osc7501Support: "native",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: true,
        enforcesSubagentFlags: false,
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      resolveBinary: () => ({ executable: "/usr/local/bin/claude", prefixArgs: [], source: "path" }),
      detectProcess: (snap) =>
        snap.process.foreground?.name === "claude"
          ? { adapterId: "claude", harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveTranscript: () => ({
        adapterId: "claude",
        status: "unavailable",
        confidence: "none",
        evidence: "none",
      }),
      readTranscript: () => ({ turns: [], isIdle: true, hasPendingSubagents: false, cursor: {} }),
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: ["/usr/local/bin/claude", "--permission-mode", "plan"],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    };
    const ephemReg = new AdapterRegistry([ephemAdapter], { loadUserDeclarative: false });
    const ephemDispatch = createMcpDispatcher({
      registry: ephemReg,
      getRex: () => localRex,
      version: "0.3.0-test",
      env,
    });
    localRex.onOpenWindow = () => {
      attachClaudePane(localRex, {
        blockId: "block:ephem-kept",
        windowId: "window:ephem",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:ephem", block_ids: ["block:ephem-kept"] };
    };
    localRex.onSubmit = (_blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      const dropPath = join(stateDir, "replies", `${reqId}.md`);
      writeFileSync(dropPath, `Ephemeral answer\n${buildReplySentinel(reqId)}\n`, "utf8");
    };
    localRex.onCloseBlock = () => {
      throw new Error("ECONNREFUSED socket busy");
    };
    const ephemAsk = await ephemDispatch({
      jsonrpc: "2.0",
      id: 72,
      method: "tools/call",
      params: { name: "ask_agent", arguments: { target: "new:claude", prompt: "Quick check" } },
    });
    const ephemPayload = JSON.parse(
      (ephemAsk?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; kept: boolean; cleanupWarning?: string };
    assert.equal(ephemPayload.status, "completed");
    assert.equal(ephemPayload.kept, true);
    assert.match(ephemPayload.cleanupWarning ?? "", /retained/);

    // 5b-2. Automatic cleanup MUST preserve a busy pane (e.g. turn B or OSC child task working
    // when turn A completes) with ZERO `closeBlock` calls and `kept: true`!
    localRex.onCloseBlock = undefined;
    let closeCallsDuringBusyCleanup = 0;
    const origCloseBlock = localRex.closeBlock.bind(localRex);
    localRex.closeBlock = (bid: string) => {
      if (bid === "block:ephem-busy") {
        closeCallsDuringBusyCleanup++;
      }
      origCloseBlock(bid);
    };
    localRex.onOpenWindow = () => {
      attachClaudePane(localRex, {
        blockId: "block:ephem-busy",
        windowId: "window:ephem-busy",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:ephem-busy", block_ids: ["block:ephem-busy"] };
    };
    localRex.onSubmit = (_blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      const dropPath = join(stateDir, "replies", `${reqId}.md`);
      writeFileSync(dropPath, `Turn A completed answer\n${buildReplySentinel(reqId)}\n`, "utf8");
      // Simulate Turn B AND an OSC child task working immediately after Turn A writes its answer!
      localRex.statuses.set("block:ephem-busy", [
        { owner: { pid: process.pid, name: "claude" }, state: "working", msg: "Turn B working" },
        { id: "subtask-b", owner: { pid: process.pid, name: "claude" }, state: "working", title: "Turn B child" },
      ]);
    };
    const busyCleanupAsk = await ephemDispatch({
      jsonrpc: "2.0",
      id: 720,
      method: "tools/call",
      params: { name: "ask_agent", arguments: { target: "new:claude", prompt: "Turn A before Turn B starts" } },
    });
    const busyCleanupPayload = JSON.parse(
      (busyCleanupAsk?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; replyMarkdown?: string; kept: boolean; cleanupWarning?: string };
    localRex.closeBlock = origCloseBlock;
    assert.equal(busyCleanupPayload.status, "completed");
    assert.equal(busyCleanupPayload.replyMarkdown, "Turn A completed answer");
    assert.equal(busyCleanupPayload.kept, true);
    assert.match(busyCleanupPayload.cleanupWarning ?? "", /currently busy/);
    assert.equal(closeCallsDuringBusyCleanup, 0, "auto-cleanup must make zero close calls on busy panes");

    // 5b-3. Non-OSC pane (Aider) showing a screen approval prompt MUST be preserved by `skipIfBusy: true`!
    const aiderApprovalLease = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "aider",
        cwd,
        ownerBlockId: "block:caller-1",
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      aiderApprovalLease.leaseId,
      {
        status: "active",
        blockId: "block:aider-approval",
        spawnedPid: process.pid,
        spawnedStartSig: getProcessStartSignature(process.pid),
      },
      env,
    );
    localRex.processes.set("block:aider-approval", {
      foreground: { pid: process.pid, name: "aider", cwd },
    });
    localRex.statuses.set("block:aider-approval", []);
    localRex.screens.set("block:aider-approval", "Apply these edits? (Y)es/(N)o");
    const closedBeforeAider = localRex.closedBlocks.length;
    const aiderBusyClose = await closeLeasedPanes(localRex, {
      blockIds: ["block:aider-approval"],
      skipIfBusy: true,
      env,
    });
    assert.equal(aiderBusyClose.closedBlocks.length, 0);
    assert.equal(localRex.closedBlocks.length, closedBeforeAider);
    assert.match(aiderBusyClose.skipped[0]?.reason ?? "", /dialog_blocked/);
    assert.equal(listActiveLeases({ blockId: "block:aider-approval" }, env).length, 1);

    // Same Aider pane with an unsent draft in its composer (`state: "ready", hasUnsentDraft: true`)
    // MUST also be preserved by `skipIfBusy: true` with zero close calls and an active lease!
    localRex.screens.set("block:aider-approval", "> please keep my draft");
    const aiderDraftClose = await closeLeasedPanes(localRex, {
      blockIds: ["block:aider-approval"],
      skipIfBusy: true,
      env,
    });
    assert.equal(aiderDraftClose.closedBlocks.length, 0);
    assert.equal(localRex.closedBlocks.length, closedBeforeAider);
    assert.match(aiderDraftClose.skipped[0]?.reason ?? "", /unsent draft/);
    assert.equal(listActiveLeases({ blockId: "block:aider-approval" }, env).length, 1);

    // 5b-4. Cleanup `whoami()` connection failure after a completed ephemeral MCP ask MUST still
    // return `isError: false`, the completed answer, `requestId`, `kept: true`, and `cleanupWarning`!
    const origWhoami = localRex.whoami.bind(localRex);
    let failWhoamiOnCleanup = false;
    localRex.whoami = () => {
      if (failWhoamiOnCleanup) {
        throw new Error("dial unix /tmp/rex.sock: connection refused during cleanup");
      }
      return origWhoami();
    };
    localRex.onOpenWindow = () => {
      attachClaudePane(localRex, {
        blockId: "block:ephem-whoami-fail",
        windowId: "window:ephem-whoami-fail",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:ephem-whoami-fail", block_ids: ["block:ephem-whoami-fail"] };
    };
    localRex.onSubmit = (_blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      const dropPath = join(stateDir, "replies", `${reqId}.md`);
      writeFileSync(
        dropPath,
        `Answer preserved despite cleanup whoami failure\n${buildReplySentinel(reqId)}\n`,
        "utf8",
      );
      failWhoamiOnCleanup = true;
    };
    const whoamiFailAsk = await ephemDispatch({
      jsonrpc: "2.0",
      id: 721,
      method: "tools/call",
      params: { name: "ask_agent", arguments: { target: "new:claude", prompt: "Succeed before cleanup disconnect" } },
    });
    localRex.whoami = origWhoami;
    assert.equal((whoamiFailAsk?.result as { isError: boolean }).isError, false);
    const whoamiFailPayload = JSON.parse(
      (whoamiFailAsk?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; requestId?: string; replyMarkdown?: string; kept: boolean; cleanupWarning?: string };
    assert.equal(whoamiFailPayload.status, "completed");
    assert.ok(whoamiFailPayload.requestId);
    assert.equal(whoamiFailPayload.replyMarkdown, "Answer preserved despite cleanup whoami failure");
    assert.equal(whoamiFailPayload.kept, true);
    assert.match(whoamiFailPayload.cleanupWarning ?? "", /Cleanup failed/);

    // 5c. Confirmed-absent pane (`no such block`) during ephemeral cleanup reports `kept: false` with no warning!
    localRex.onOpenWindow = () => {
      attachClaudePane(localRex, {
        blockId: "block:ephem-gone",
        windowId: "window:ephem2",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:ephem2", block_ids: ["block:ephem-gone"] };
    };
    localRex.onCloseBlock = () => {
      throw new Error("Error: no such block");
    };
    const ephemGoneAsk = await ephemDispatch({
      jsonrpc: "2.0",
      id: 73,
      method: "tools/call",
      params: { name: "ask_agent", arguments: { target: "new:claude", prompt: "Quick check 2" } },
    });
    const ephemGonePayload = JSON.parse(
      (ephemGoneAsk?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; kept: boolean; cleanupWarning?: string };
    assert.equal(ephemGonePayload.status, "completed");
    assert.equal(ephemGonePayload.kept, false);
    assert.equal(ephemGonePayload.cleanupWarning, undefined);
    localRex.onCloseBlock = undefined;

    // 5d. Local `--cwd` override pointing at another checkout MUST NOT authorize cross-repo peek/ask,
    //     AND scoped `list_agents` MUST NOT serialize aliases belonging to hidden other-repo panes!
    const otherCheckout = join(tmp, "other-checkout");
    mkdirSync(otherCheckout, { recursive: true });
    attachClaudePane(localRex, {
      blockId: "block:other-repo-pane",
      windowId: "window:peer",
      pid: 2099,
      cwd: otherCheckout,
      screen: "Secret other checkout\n❯ ",
    });
    await setPaneAlias(
      {
        alias: "@other-secret",
        blockId: "block:other-repo-pane",
        serverInstanceId: localRex.who.instance_id,
        hostId: localRex.who.host_id,
        harness: "claude",
      },
      env,
    );
    const scopedDisc = discoverAgents(localRex, registry, { includeSelf: true, env });
    assert.ok(!JSON.stringify(scopedDisc).includes("other-secret"), "scoped discovery must not leak other-repo alias");
    assert.ok(!JSON.stringify(scopedDisc).includes("block:other-repo-pane"), "scoped discovery must not leak other-repo blockId");
    // Yet resolver still recognizes `@other-secret` as an out-of-scope registered binding!
    assert.throws(
      () => resolveTargetPeer(scopedDisc, registry, "@other-secret"),
      /closed or outside current discovery scope/,
    );
    const mcpScopedList = await dispatch({
      jsonrpc: "2.0",
      id: 731,
      method: "tools/call",
      params: { name: "list_agents", arguments: {} },
    });
    const mcpListText = (mcpScopedList?.result as { content: Array<{ text: string }> }).content[0]!.text;
    assert.ok(!mcpListText.includes("other-secret"), "MCP list_agents must not leak out-of-scope aliases");

    assert.throws(
      () =>
        peekPeer(localRex, registry, {
          target: "block:other-repo-pane",
          cwdFilter: otherCheckout,
          allowCrossRepo: false,
          allowScreenFallback: true,
          env,
        }),
      /No peer agent/,
    );
    await assert.rejects(
      () =>
        askPeer(localRex, registry, {
          target: "block:other-repo-pane",
          prompt: "Should refuse",
          cwdFilter: otherCheckout,
          allowCrossRepo: false,
          env,
        }),
      /No peer agent/,
    );
    const mcpCrossPeek = await dispatch({
      jsonrpc: "2.0",
      id: 74,
      method: "tools/call",
      params: {
        name: "peek_agent",
        arguments: { target: "block:other-repo-pane", cwd: otherCheckout, allow_screen: true },
      },
    });
    assert.equal((mcpCrossPeek?.result as { isError: boolean }).isError, true);
    const mcpCrossAsk = await dispatch({
      jsonrpc: "2.0",
      id: 75,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "block:other-repo-pane", prompt: "Should refuse", cwd: otherCheckout },
      },
    });
    assert.equal((mcpCrossAsk?.result as { isError: boolean }).isError, true);

    // 5d2. MCP `wait_seconds` enforces [1, 600] across wait_request, ask_agent, and fanout_agents!
    for (const [toolName, toolArgs] of [
      ["wait_request", { request_id: "req-any", wait_seconds: 601 }],
      ["ask_agent", { target: "block:peer-mcp", prompt: "hi", wait_seconds: 601, no_wait: true }],
      ["fanout_agents", { harnesses: ["claude"], prompt: "hi", wait_seconds: 601 }],
    ] as const) {
      const overMax = await dispatch({
        jsonrpc: "2.0",
        id: 76,
        method: "tools/call",
        params: { name: toolName, arguments: toolArgs },
      });
      assert.equal((overMax?.result as { isError: boolean }).isError, true, `${toolName} must reject 601`);
      assert.match(
        (overMax?.result as { content: Array<{ text: string }> }).content[0]!.text,
        /between 1 and 600/,
      );
    }
    const atMax = await dispatch({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "ask_agent", arguments: { target: "block:peer-mcp", prompt: "ok at 600", wait_seconds: 600, no_wait: true } },
    });
    assert.equal((atMax?.result as { isError: boolean }).isError, false, "ask_agent must accept 600");

    // 5d3. MCP `fanout_agents` rejects typo mode ("headles") BEFORE selecting a Rex client!
    let fanoutGetRexCalls = 0;
    const typoDispatch = createMcpDispatcher({
      registry,
      getRex: () => {
        fanoutGetRexCalls++;
        return localRex;
      },
      version: "0.3.0-test",
      env,
    });
    const typoModeRes = await typoDispatch({
      jsonrpc: "2.0",
      id: 78,
      method: "tools/call",
      params: { name: "fanout_agents", arguments: { harnesses: ["claude"], prompt: "hi", mode: "headles" } },
    });
    assert.equal((typoModeRes?.result as { isError: boolean }).isError, true);
    assert.match(
      (typoModeRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /Invalid fanout_agents mode/,
    );
    assert.equal(fanoutGetRexCalls, 0, "invalid fanout mode must make zero Rex client calls");

    // 5e. Concurrent MCP stdio dispatch: a `ping` sent right after a 1s `wait_request` finishes FIRST!
    const slowAsk = await askPeer(localRex, registry, {
      target: "block:peer-mcp",
      prompt: "Long wait test",
      noWait: true,
      env,
    });
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const responseIds: Array<number | string | null> = [];
    let outBuf = "";
    outStream.setEncoding("utf8");
    outStream.on("data", (chunk: string) => {
      outBuf += chunk;
      let nl: number;
      while ((nl = outBuf.indexOf("\n")) !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) {
          responseIds.push((JSON.parse(line) as { id: number | string | null }).id);
        }
      }
    });
    const srvPromise = runMcpStdioServer(
      {
        registry,
        getRex: () => localRex,
        version: "0.3.0-test",
        env,
      },
      { input: inStream, output: outStream },
    );
    inStream.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 200,
        method: "tools/call",
        params: { name: "wait_request", arguments: { request_id: slowAsk.requestId, wait_seconds: 1 } },
      }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 201, method: "ping" }) +
        "\n",
    );
    inStream.end();
    await srvPromise;
    assert.deepEqual(responseIds, [201, 200], "ping must complete before pending wait_request");

    // 5f. Overlapping wait_request calls MUST NOT overwrite a saved completed reply with stale `running`!
    localRex.onSubmit = undefined;
    const overlapAsk = await askPeer(localRex, registry, {
      target: "block:peer-mcp",
      prompt: "Overlap wait test",
      noWait: true,
      env,
    });
    const dropPathOverlap = join(stateDir, "replies", `${overlapAsk.requestId}.md`);
    const overlapTimer = setTimeout(() => {
      writeFileSync(
        dropPathOverlap,
        `Concurrent reply preserved\n${buildReplySentinel(overlapAsk.requestId)}\n`,
        "utf8",
      );
    }, 650);
    let shortWait;
    let longWait;
    try {
      [shortWait, longWait] = await Promise.all([
        waitForPeerRequest(localRex, registry, overlapAsk.requestId, { waitMs: 500, env }),
        waitForPeerRequest(localRex, registry, overlapAsk.requestId, { waitMs: 4000, env }),
      ]);
    } finally {
      clearTimeout(overlapTimer);
    }
    assert.equal(longWait.status, "completed");
    assert.equal(longWait.replyMarkdown, "Concurrent reply preserved");
    assert.ok(shortWait.status === "running" || shortWait.status === "completed");
    const afterOverlap = getPeerRequestResult(overlapAsk.requestId, { env });
    assert.equal(afterOverlap.status, "completed");
    assert.equal(afterOverlap.replyMarkdown, "Concurrent reply preserved");
    // Even if a stale waiter attempts to persist `running` OR `failed` (after pane closes), completed state is preserved!
    const completedRec = readRequestRecord(overlapAsk.requestId, env)!;
    saveRequestRecord({ ...completedRec, status: "running", replyMarkdown: undefined }, env);
    saveRequestRecord({ ...completedRec, status: "failed", replyMarkdown: undefined, error: "pane closed" }, env);
    assert.equal(getPeerRequestResult(overlapAsk.requestId, { env }).status, "completed");
    assert.equal(getPeerRequestResult(overlapAsk.requestId, { env }).replyMarkdown, "Concurrent reply preserved");

    // 5g. Compiled MCP stdio server MUST NOT collide local client cache key with a remote host named `__local__`!
    const cacheArgLog = join(tmp, "mcp-cache-rex.log");
    const fakeCacheRexBin = join(tmp, "fake-cache-rex");
    writeFileSync(
      fakeCacheRexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cacheArgLog)}, JSON.stringify(args) + "\\n");
if (args.includes("whoami")) {
  const srvIdx = args.indexOf("--server");
  const srv = srvIdx !== -1 ? args[srvIdx + 1] : "local";
  console.log(JSON.stringify({ instance_id: "inst-" + srv, host_id: "host-" + srv, rex_version: "1.0.2" }));
} else if (args.includes("ls")) {
  console.log(JSON.stringify({ sessions: [] }));
} else {
  console.log("{}");
}
`,
      "utf8",
    );
    chmodSync(fakeCacheRexBin, 0o755);
    const cliEntryCache = join(process.cwd(), "dist", "src", "cli.js");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [cliEntryCache, "mcp"], {
        env: { ...env, REX_CLI_PATH: fakeCacheRexBin, PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let errOut = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        errOut += d;
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code !== 0) rejectPromise(new Error(`mcp exited ${code}: ${errOut}`));
        else resolvePromise();
      });
      child.stdin.write(
        [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_agents", arguments: {} } }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_agents", arguments: { host: "__local__" } } }),
        ].join("\n") + "\n",
      );
      child.stdin.end();
    });
    const mcpRexCalls = readFileSync(cacheArgLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.ok(
      mcpRexCalls.some((a) => a[0] === "--server" && a[1] === "__local__"),
      "host '__local__' must pass --server __local__ instead of reusing the local cache slot",
    );

    // 5h. Two separate Node processes calling `saveRequestRecordAtomic` concurrently MUST retain
    //     the `completed` reply even when a competing process races to write `failed`!
    const stateModUrl = new URL("../src/rex/state.js", import.meta.url).href;
    const completedBase = readRequestRecord(overlapAsk.requestId, env)!;
    const twoProcId = "req-two-proc-atomic";
    saveRequestRecord({ ...completedBase, requestId: twoProcId, status: "running", replyMarkdown: undefined }, env);
    const runChildWriter = (payload: Record<string, unknown>) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        const script = `
          const { saveRequestRecordAtomic } = await import(${JSON.stringify(stateModUrl)});
          const rec = ${JSON.stringify(payload)};
          for (let i = 0; i < 6; i++) {
            await saveRequestRecordAtomic(rec);
          }
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let errOut = "";
        child.stderr.on("data", (d: Buffer) => {
          errOut += d.toString("utf8");
        });
        child.on("error", rejectPromise);
        child.on("close", (code) => {
          if (code !== 0) rejectPromise(new Error(`writer child exited ${code}: ${errOut}`));
          else resolvePromise();
        });
      });
    await Promise.all([
      runChildWriter({
        ...completedBase,
        requestId: twoProcId,
        status: "completed",
        replyMarkdown: "Two-process reply preserved",
      }),
      runChildWriter({
        ...completedBase,
        requestId: twoProcId,
        status: "failed",
        replyMarkdown: undefined,
        error: "pane closed",
      }),
    ]);
    const twoProcAfter = getPeerRequestResult(twoProcId, { env });
    assert.equal(twoProcAfter.status, "completed");
    assert.equal(twoProcAfter.replyMarkdown, "Two-process reply preserved");

    // 5h2. On wait timeout, if another waiter saved `blocked` or `failed`, `waitForPeerRequest`
    //      MUST return that winning terminal status + diagnostic (agreeing with `getPeerRequestResult`)!
    for (const termStatus of ["blocked", "failed"] as const) {
      const termAsk = await askPeer(localRex, registry, {
        target: "block:peer-mcp",
        prompt: `Concurrent ${termStatus} test`,
        noWait: true,
        env,
      });
      const baseRec = readRequestRecord(termAsk.requestId, env)!;
      const tmr = setTimeout(() => {
        saveRequestRecord(
          {
            ...baseRec,
            status: termStatus,
            blockedKind: termStatus === "blocked" ? "permission" : null,
            error: `Concurrent ${termStatus} reason`,
          },
          env,
        );
      }, 150);
      let waitedTerm;
      try {
        waitedTerm = await waitForPeerRequest(localRex, registry, termAsk.requestId, {
          waitMs: 500,
          env,
        });
      } finally {
        clearTimeout(tmr);
      }
      const fetchedTerm = getPeerRequestResult(termAsk.requestId, { env });
      assert.equal(waitedTerm.status, termStatus);
      assert.equal(fetchedTerm.status, termStatus);
      assert.equal(waitedTerm.error, `Concurrent ${termStatus} reason`);
      assert.equal(waitedTerm.resumeCommand, undefined);
    }

    // 5i. MCP `spawn_agent` with `split: "right"` preserves the local split anchor when a host label
    //     resolves to the local Rex instance, while a genuinely remote host still refuses local split!
    const localAliasSplitRex = new MockRexServer({
      server: "local-alias",
      instanceId: localRex.who.instance_id,
      hostId: localRex.who.host_id,
    });
    localAliasSplitRex.who.block_id = "block:caller-A";
    localAliasSplitRex.onOpenSplit = () => {
      attachClaudePane(localAliasSplitRex, {
        blockId: "block:split-alias-1",
        windowId: "window:caller",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { block_ids: ["block:split-alias-1"] };
    };
    const genuineRemoteSplitRex = new MockRexServer({ server: "remote-box" });
    localRex.onOpenSplit = () => {
      attachClaudePane(localRex, {
        blockId: "block:split-local-1",
        windowId: "window:caller",
        pid: process.pid,
        cwd,
        state: "idle",
        screen: "❯ ",
      });
      return { block_ids: ["block:split-local-1"] };
    };
    const splitDispatch = createMcpDispatcher({
      registry: ephemReg,
      getRex: (srv) => {
        if (!srv) return localRex;
        if (srv === "local-alias") return localAliasSplitRex;
        return genuineRemoteSplitRex;
      },
      version: "0.3.0-test",
      env,
    });
    const splitUnlabeled = await splitDispatch({
      jsonrpc: "2.0",
      id: 80,
      method: "tools/call",
      params: { name: "spawn_agent", arguments: { harness: "claude", split: "right" } },
    });
    assert.equal((splitUnlabeled?.result as { isError: boolean }).isError, false);
    const splitLabeledLocal = await splitDispatch({
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: { name: "spawn_agent", arguments: { harness: "claude", split: "right", host: "local-alias" } },
    });
    assert.equal((splitLabeledLocal?.result as { isError: boolean }).isError, false);
    assert.equal(localRex.openedSplits[0]?.anchorBlockId, "block:caller-A");
    assert.equal(localAliasSplitRex.openedSplits[0]?.anchorBlockId, "block:caller-A");
    const splitRemoteRefused = await splitDispatch({
      jsonrpc: "2.0",
      id: 82,
      method: "tools/call",
      params: { name: "spawn_agent", arguments: { harness: "claude", split: "right", host: "remote-box" } },
    });
    assert.equal((splitRemoteRefused?.result as { isError: boolean }).isError, true);
    assert.equal(genuineRemoteSplitRex.openedSplits.length, 0);

    // 5j. MCP `ask_agent` rejects `headless: true` + `no_wait: true` BEFORE launching any headless worker!
    let headlessLaunches = 0;
    const headlessSpyAdapter: HarnessAdapter = {
      ...ephemAdapter,
      capabilities: { ...ephemAdapter.capabilities, headlessExec: true },
      buildHeadlessExec: () => {
        headlessLaunches++;
        throw new Error("should not launch headless when no_wait=true");
      },
    };
    const headlessSpyDispatch = createMcpDispatcher({
      registry: new AdapterRegistry([headlessSpyAdapter], { loadUserDeclarative: false }),
      getRex: () => localRex,
      version: "0.3.0-test",
      env,
    });
    const badHeadlessNoWait = await headlessSpyDispatch({
      jsonrpc: "2.0",
      id: 83,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "new:claude", prompt: "Should reject", headless: true, no_wait: true },
      },
    });
    assert.equal((badHeadlessNoWait?.result as { isError: boolean }).isError, true);
    assert.match(
      (badHeadlessNoWait?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /Cannot combine headless=true with no_wait=true/,
    );
    assert.equal(headlessLaunches, 0);

    // 6. Rejects host="all" on single-host tools.
    const badHost = await dispatch({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "peek_agent", arguments: { target: "block:peer-mcp", host: "all" } },
    });
    assert.equal((badHost?.result as { isError: boolean }).isError, true);

    // 7. Real spawned CLI `node dist/src/cli.js mcp` survives `null`, `[]`, and malformed JSON, then answers `ping`!
    const cliEntry = join(process.cwd(), "dist", "src", "cli.js");
    const lines = await new Promise<string[]>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [cliEntry, "mcp"], {
        env: { ...env, PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errOut = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        out += d;
      });
      child.stderr.on("data", (d: string) => {
        errOut += d;
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code !== 0) {
          rejectPromise(new Error(`cli mcp exited ${code}: ${errOut}`));
          return;
        }
        resolvePromise(out.trim().split("\n").filter(Boolean));
      });

      child.stdin.write(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
          }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "notifications/example" }),
          JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: false,
            method: "tools/call",
            params: { name: "list_adapters", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            method: "tools/call",
            params: { name: "list_adapters", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1.5,
            method: "tools/call",
            params: { name: "list_adapters", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 77,
            method: "tools/call",
            params: { name: "missing_review_tool", arguments: {} },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 78,
            method: "tools/call",
            params: { name: "get_result", arguments: { request_id: "nonexistent-request-id" } },
          }),
          "null",
          "[]",
          "{not-valid-json",
          JSON.stringify([
            { jsonrpc: "2.0", id: 101, method: "ping" },
            {},
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 102, method: "ping" },
          ]),
          JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }),
          JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
        ].join("\n") + "\n",
      );
      child.stdin.end();
    });

    // 14 responses: initialize (id 1), notifications/example with id 2 (-32601), id:{} (-32600),
    // id:false (-32600), id:null (-32600), id:1.5 (-32600), missing_review_tool (id 77, -32602),
    // failing known tool get_result (id 78, result.isError=true), null (-32600), [] (-32600),
    // bad json (-32700), batch [101, -32600, 102], ping (id 0), ping (id 99);
    // id-less notifications produce no response!
    assert.equal(lines.length, 14);
    const parsedFrames = lines.map((l) => JSON.parse(l) as unknown);
    const single = parsedFrames.filter(
      (f): f is { id: number | null; result?: { isError?: boolean }; error?: { code: number } } => !Array.isArray(f),
    );
    const batch = parsedFrames.find((f): f is Array<{ id: number | null; result?: unknown; error?: { code: number } }> => Array.isArray(f));
    assert.equal(single.find((r) => r.id === 1)?.id, 1);
    assert.equal(single.find((r) => r.id === 2)?.error?.code, -32601);
    assert.equal(single.find((r) => r.id === 77)?.error?.code, -32602);
    assert.equal(single.find((r) => r.id === 77)?.result, undefined);
    assert.equal(single.find((r) => r.id === 78)?.result?.isError, true);
    assert.equal(single.find((r) => r.id === 78)?.error, undefined);
    assert.equal(single.filter((r) => r.id === null && r.error?.code === -32600).length, 6);
    assert.equal(single.filter((r) => r.error?.code === -32700).length, 1);
    assert.equal(batch?.length, 3);
    assert.deepEqual(batch?.[0], { jsonrpc: "2.0", id: 101, result: {} });
    assert.equal(batch?.[1]?.id, null);
    assert.equal(batch?.[1]?.error?.code, -32600);
    assert.deepEqual(batch?.[2], { jsonrpc: "2.0", id: 102, result: {} });
    assert.deepEqual(single.find((r) => r.id === 0)?.result, {});
    assert.deepEqual(single.find((r) => r.id === 99)?.result, {});

    // Verify directly that invalid MCP `id` values (`{}`, `false`, `null`, `1.5`) reject with -32600
    // (id: null) BEFORE dispatching any tool handler (zero tool invocations), while `0` succeeds!
    let invalidIdGetRexCalls = 0;
    const guardDispatch = createMcpDispatcher({
      version: "0.3.0-test",
      registry,
      env,
      getRex: () => {
        invalidIdGetRexCalls++;
        return localRex;
      },
    });
    for (const invalidId of [{}, false, null, 1.5]) {
      const badPing = await guardDispatch({ jsonrpc: "2.0", id: invalidId, method: "ping" });
      assert.equal(badPing?.id, null);
      assert.equal(badPing?.error?.code, -32600);
      const badCall = await guardDispatch({
        jsonrpc: "2.0",
        id: invalidId,
        method: "tools/call",
        params: { name: "list_agents", arguments: {} },
      });
      assert.equal(badCall?.id, null);
      assert.equal(badCall?.error?.code, -32600);
    }
    assert.equal(invalidIdGetRexCalls, 0, "invalid MCP request ids must reject before invoking any tool");
    const zeroIdPing = await guardDispatch({ jsonrpc: "2.0", id: 0, method: "ping" });
    assert.deepEqual(zeroIdPing, { jsonrpc: "2.0", id: 0, result: {} });
    const afterBadIdPing = await guardDispatch({ jsonrpc: "2.0", id: 100, method: "ping" });
    assert.deepEqual(afterBadIdPing, { jsonrpc: "2.0", id: 100, result: {} });
    const unknownToolRes = await guardDispatch({
      jsonrpc: "2.0",
      id: "unk-1",
      method: "tools/call",
      params: { name: "missing_review_tool", arguments: {} },
    });
    assert.equal(unknownToolRes?.id, "unk-1");
    assert.equal(unknownToolRes?.error?.code, -32602);
    assert.equal(unknownToolRes?.result, undefined);
    const knownToolFailureRes = await guardDispatch({
      jsonrpc: "2.0",
      id: "fail-1",
      method: "tools/call",
      params: { name: "get_result", arguments: { request_id: "nonexistent-request-id" } },
    });
    assert.equal(knownToolFailureRes?.id, "fail-1");
    assert.equal(knownToolFailureRes?.error, undefined);
    assert.equal((knownToolFailureRes?.result as { isError?: boolean } | undefined)?.isError, true);

    // Malformed non-object `arguments` envelope (e.g. `arguments: []`) MUST reject with RPC -32602
    // and the original ID before reaching tool execution (zero tool invocations)!
    for (const badArgs of [[], null, "not-an-object"]) {
      const malformedArgsRes = await guardDispatch({
        jsonrpc: "2.0",
        id: "bad-args-1",
        method: "tools/call",
        params: { name: "list_adapters", arguments: badArgs },
      });
      assert.equal(malformedArgsRes?.id, "bad-args-1");
      assert.equal(malformedArgsRes?.error?.code, -32602);
      assert.equal(malformedArgsRes?.result, undefined);
    }
    assert.equal(invalidIdGetRexCalls, 0, "malformed arguments envelope must reject before invoking any tool");

    // Batched `initialize` MUST be rejected with -32600 (id: null) and ZERO member invocations;
    // a subsequent standalone `initialize` for MCP `2025-06-18` on the SAME connection MUST then
    // negotiate `2025-06-18` and reject later JSON-RPC batches with -32600 and ZERO tool invocations,
    // while subsequent single requests still succeed!
    let juneBatchGetRexCalls = 0;
    const juneIn = new PassThrough();
    const juneOut = new PassThrough();
    let juneRaw = "";
    juneOut.setEncoding("utf8");
    juneOut.on("data", (d: string) => {
      juneRaw += d;
    });
    const juneServerPromise = runMcpStdioServer(
      {
        version: "0.3.0-test",
        registry,
        env,
        getRex: () => {
          juneBatchGetRexCalls++;
          return localRex;
        },
      },
      { input: juneIn, output: juneOut },
    );
    juneIn.write(
      [
        JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
          },
          { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "ping" },
          { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
        JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
      ].join("\n") + "\n",
    );
    juneIn.end();
    await juneServerPromise;
    const juneFrames = juneRaw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { id: number | null; result?: { protocolVersion?: string }; error?: { code: number } });
    assert.equal(juneFrames.length, 4);
    assert.equal(juneFrames[0]?.id, null);
    assert.equal(juneFrames[0]?.error?.code, -32600);
    assert.equal(juneFrames[1]?.id, 2);
    assert.equal(juneFrames[1]?.result?.protocolVersion, "2025-06-18");
    assert.equal(juneFrames[2]?.id, null);
    assert.equal(juneFrames[2]?.error?.code, -32600);
    assert.equal(juneBatchGetRexCalls, 0, "batched initialize and 2025-06-18 batch rejection must execute zero tools");
    assert.deepEqual(juneFrames[3], { jsonrpc: "2.0", id: 12, result: {} });

    // Negotiating MCP `2024-11-05` (before batching was introduced in `2025-03-26`) MUST ALSO
    // reject JSON-RPC batches with -32600 (id: null) and ZERO tool invocations!
    let novBatchGetRexCalls = 0;
    const novIn = new PassThrough();
    const novOut = new PassThrough();
    let novRaw = "";
    novOut.setEncoding("utf8");
    novOut.on("data", (d: string) => {
      novRaw += d;
    });
    const novServerPromise = runMcpStdioServer(
      {
        version: "0.3.0-test",
        registry,
        env,
        getRex: () => {
          novBatchGetRexCalls++;
          return localRex;
        },
      },
      { input: novIn, output: novOut },
    );
    novIn.write(
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
        }),
        JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "ping" },
          { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
        JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
      ].join("\n") + "\n",
    );
    novIn.end();
    await novServerPromise;
    const novFrames = novRaw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { id: number | null; result?: { protocolVersion?: string }; error?: { code: number } });
    assert.equal(novFrames.length, 3);
    assert.equal(novFrames[0]?.id, 1);
    assert.equal(novFrames[0]?.result?.protocolVersion, "2024-11-05");
    assert.equal(novFrames[1]?.id, null);
    assert.equal(novFrames[1]?.error?.code, -32600);
    assert.equal(novBatchGetRexCalls, 0, "2024-11-05 batch rejection must execute zero tools");
    assert.deepEqual(novFrames[2], { jsonrpc: "2.0", id: 12, result: {} });

    // On a fresh stdio connection BEFORE initialization, a batch MUST be rejected with -32600 and
    // ZERO tool invocations; after negotiating `2025-03-26`, the same batch runs once and succeeds!
    let preInitBatchGetRexCalls = 0;
    const preInitIn = new PassThrough();
    const preInitOut = new PassThrough();
    let preInitRaw = "";
    preInitOut.setEncoding("utf8");
    preInitOut.on("data", (d: string) => {
      preInitRaw += d;
    });
    const preInitServerPromise = runMcpStdioServer(
      {
        version: "0.3.0-test",
        registry,
        env,
        getRex: () => {
          preInitBatchGetRexCalls++;
          return localRex;
        },
      },
      { input: preInitIn, output: preInitOut },
    );
    preInitIn.write(
      [
        JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
        // Malformed initialize (missing params) MUST return -32602 and MUST NOT enable March batching!
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize" }),
        JSON.stringify([
          { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
        }),
        JSON.stringify([
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_agents", arguments: {} } },
        ]),
      ].join("\n") + "\n",
    );
    preInitIn.end();
    await preInitServerPromise;
    const preInitFrames = preInitRaw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as unknown);
    assert.equal(preInitFrames.length, 5);
    const preInitReject = preInitFrames[0] as { id: number | null; error?: { code: number } };
    assert.equal(preInitReject.id, null);
    assert.equal(preInitReject.error?.code, -32600);
    const badInitReject = preInitFrames[1] as { id: number | null; error?: { code: number } };
    assert.equal(badInitReject.id, 10);
    assert.equal(badInitReject.error?.code, -32602);
    const afterBadInitBatch = preInitFrames[2] as { id: number | null; error?: { code: number } };
    assert.equal(afterBadInitBatch.id, null);
    assert.equal(afterBadInitBatch.error?.code, -32600);
    const preInitHandshake = preInitFrames[3] as { id: number; result?: { protocolVersion?: string } };
    assert.equal(preInitHandshake.id, 2);
    assert.equal(preInitHandshake.result?.protocolVersion, "2025-03-26");
    const postMarchBatch = preInitFrames[4] as Array<{ id: number; result?: { isError?: boolean } }>;
    assert.equal(Array.isArray(postMarchBatch), true);
    assert.equal(postMarchBatch.length, 1);
    assert.equal(postMarchBatch[0]?.id, 3);
    assert.equal(postMarchBatch[0]?.result?.isError, false);
    assert.equal(
      preInitBatchGetRexCalls,
      1,
      "pre-init and post-malformed-init batches must execute zero tools; post-2025-03-26 batch must execute once",
    );

    // `mcp --print-config` MUST preserve `--host <label>` as separate argv elements when supplied,
    // and emit `["mcp"]` when omitted!
    assert.deepEqual(buildMcpClientConfigSnippet("rex-agents", { host: "review-remote" }), {
      mcpServers: { "rex-agents": { command: "rex-agents", args: ["mcp", "--host", "review-remote"] } },
    });
    const cliPrintDefault = execFileSync(process.execPath, [cliEntry, "mcp", "--print-config"], {
      encoding: "utf8",
      env,
    });
    assert.deepEqual(JSON.parse(cliPrintDefault), {
      mcpServers: { "rex-agents": { command: "rex-agents", args: ["mcp"] } },
    });
    const cliPrintHost = execFileSync(
      process.execPath,
      [cliEntry, "mcp", "--host", "review-remote", "--print-config"],
      { encoding: "utf8", env },
    );
    assert.deepEqual(JSON.parse(cliPrintHost), {
      mcpServers: { "rex-agents": { command: "rex-agents", args: ["mcp", "--host", "review-remote"] } },
    });

    // 8. Real spawned `rex-agents mcp --host mac-mini`: `list_agents(host="all")` and `list_hosts`
    // MUST use the local Rex client (reporting local and mac-mini once each under their real IDs),
    // while omitted `host` still defaults to `mac-mini`!
    const fakeTwoHostBin = join(tmp, "fake-two-host-rex");
    writeFileSync(
      fakeTwoHostBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const srvIdx = args.indexOf("--server");
const srv = srvIdx !== -1 ? args[srvIdx + 1] : null;
if (args.includes("hosts")) {
  console.log(JSON.stringify({ home: null, hosts: [{ label: "mac-mini", endpoint: "10.0.0.5:7421", reached: true }], warnings: [] }));
} else if (args.includes("whoami")) {
  if (srv === "mac-mini") {
    console.log(JSON.stringify({ instance_id: "inst-remote-mini", host_id: "host-remote-mini", rex_version: "1.0.2" }));
  } else {
    console.log(JSON.stringify({ instance_id: "inst-local-mac", host_id: "host-local-mac", rex_version: "1.0.2" }));
  }
} else if (args.includes("ls")) {
  console.log(JSON.stringify({ sessions: [] }));
} else {
  console.log("{}");
}
`,
      "utf8",
    );
    chmodSync(fakeTwoHostBin, 0o755);

    const spyBinDir = join(tmp, "spy-headless-bin");
    mkdirSync(spyBinDir, { recursive: true });
    const spyMarkerFile = join(tmp, "spy-headless-launched.txt");
    const spyClaude = join(spyBinDir, "claude");
    writeFileSync(
      spyClaude,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(spyMarkerFile)}, "launched\\n");
console.log("should never run");
`,
      "utf8",
    );
    chmodSync(spyClaude, 0o755);

    const twoHostLines = await new Promise<string[]>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [cliEntry, "mcp", "--host", "mac-mini"], {
        env: { ...env, PATH: `${spyBinDir}:${process.env.PATH ?? ""}`, REX_CLI_PATH: fakeTwoHostBin },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errOut = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        out += d;
      });
      child.stderr.on("data", (d: string) => {
        errOut += d;
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code !== 0) {
          rejectPromise(new Error(`cli mcp --host mac-mini exited ${code}: ${errOut}`));
          return;
        }
        resolvePromise(out.trim().split("\n").filter(Boolean));
      });
      child.stdin.write(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } },
          }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_hosts", arguments: {} } }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "list_agents", arguments: { host: "all", allow_cross_repo: true } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "list_agents", arguments: { allow_cross_repo: true } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "ask_agent", arguments: { target: "new:claude", prompt: "Reject remote default headless", headless: true } },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "fanout_agents", arguments: { harnesses: ["claude"], prompt: "Reject remote default headless", mode: "headless" } },
          }),
        ].join("\n") + "\n",
      );
      child.stdin.end();
    });

    const byId = new Map<number, { result?: { content?: Array<{ text: string }>; isError?: boolean } }>();
    for (const l of twoHostLines) {
      const obj = JSON.parse(l) as { id: number; result?: { content?: Array<{ text: string }>; isError?: boolean } };
      byId.set(obj.id, obj);
    }
    const hostsPayload = JSON.parse(byId.get(2)?.result?.content?.[0]?.text ?? "{}") as {
      local?: { serverInstanceId?: string };
    };
    assert.equal(hostsPayload.local?.serverInstanceId, "inst-local-mac");

    const allAgentsPayload = JSON.parse(byId.get(3)?.result?.content?.[0]?.text ?? "{}") as {
      hostResults?: Array<{ host: string; serverInstanceId: string }>;
    };
    assert.equal(allAgentsPayload.hostResults?.length, 2);
    assert.deepEqual(
      allAgentsPayload.hostResults?.map((h) => ({ host: h.host, serverInstanceId: h.serverInstanceId })),
      [
        { host: "local", serverInstanceId: "inst-local-mac" },
        { host: "mac-mini", serverInstanceId: "inst-remote-mini" },
      ],
    );

    const defaultHostPayload = JSON.parse(byId.get(4)?.result?.content?.[0]?.text ?? "{}") as {
      serverInstanceId?: string;
    };
    assert.equal(defaultHostPayload.serverInstanceId, "inst-remote-mini");

    // Both headless calls with omitted `host` under `mcp --host mac-mini` MUST fail with host conflict and 0 local launches!
    assert.equal(byId.get(5)?.result?.isError, true);
    assert.match(byId.get(5)?.result?.content?.[0]?.text ?? "", /Cannot combine host with headless=true/);
    assert.equal(byId.get(6)?.result?.isError, true);
    assert.match(byId.get(6)?.result?.content?.[0]?.text ?? "", /Cannot combine host with mode='headless'/);
    assert.equal(existsSync(spyMarkerFile), false, "headless calls under remote default host must make zero local launches");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
