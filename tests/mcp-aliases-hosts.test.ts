import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import {
  askPeer,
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
  listPaneAliases,
  normalizeAliasName,
  removePaneAlias,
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
    useLoginShell?: boolean;
    command?: readonly string[];
  }> = [];
  openedSplits: Array<{
    anchorBlockId: string;
    cwd: string;
    useLoginShell?: boolean;
    command?: readonly string[];
  }> = [];
  hostsResponse: RexHostsResponse = { home: null, hosts: [], warnings: [] };
  remoteClients = new Map<string, RexClient | (() => RexClient)>();
  onSubmit?: (blockId: string, text: string) => void;
  onOpenWindow?: (opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    useLoginShell?: boolean;
    command?: readonly string[];
  }) => NewPaneResult;
  onOpenSplit?: (opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    cwd: string;
    useLoginShell?: boolean;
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
  captureBlock(blockId: string): string {
    return this.screens.get(blockId) ?? "";
  }
  submitText(blockId: string, text: string): void {
    this.onSubmit?.(blockId, text);
  }
  openWindow(opts: {
    sessionId?: string;
    name: string;
    cwd: string;
    useLoginShell?: boolean;
    command?: readonly string[];
  }): NewPaneResult {
    this.openedWindows.push({
      name: opts.name,
      cwd: opts.cwd,
      useLoginShell: opts.useLoginShell,
      command: opts.command,
    });
    if (this.onOpenWindow) return this.onOpenWindow(opts);
    return { window_id: "window:spawned", block_ids: ["block:spawned-1"] };
  }
  openSplit(opts: {
    anchorBlockId: string;
    direction: "right" | "left" | "above" | "below";
    cwd: string;
    useLoginShell?: boolean;
    command?: readonly string[];
  }): NewPaneResult {
    this.openedSplits.push({
      anchorBlockId: opts.anchorBlockId,
      cwd: opts.cwd,
      useLoginShell: opts.useLoginShell,
      command: opts.command,
    });
    if (this.onOpenSplit) return this.onOpenSplit(opts);
    return { block_ids: ["block:split-1"] };
  }
  closeBlock(blockId: string): void {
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
    state?: "idle" | "done" | "working";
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
      msg: "ready",
    },
  ]);
  if (opts.screen) srv.screens.set(opts.blockId, opts.screen);
  if (opts.title) srv.titles.set(opts.blockId, opts.title);
}

test("Pane aliases: validation, private storage, @mention resolution, self refusal, spawn --as, and close cleanup", async () => {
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
    const cwd = process.cwd();
    attachClaudePane(rex, { blockId: "block:caller", windowId: "window:caller", pid: 1001, cwd });
    attachClaudePane(rex, {
      blockId: "block:peer-1",
      windowId: "window:peer",
      pid: 2001,
      cwd,
      screen: "Claude output for peer-1\n❯ ",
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

    // Refuses to close an unleased human pane even when addressed via @alias!
    const refusedClose = await closeLeasedPanes(rex, { blockIds: ["@reviewer"], env });
    assert.equal(refusedClose.closedBlocks.length, 0);
    assert.equal(refusedClose.skipped.length, 1);
    assert.match(refusedClose.skipped[0]!.reason, /unleased pane/);
    assert.equal(listPaneAliases({ serverInstanceId: rex.who.instance_id }, env).length, 2);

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
    assert.equal(rex.openedWindows[0]?.useLoginShell, false);
    assert.ok(listPaneAliases({ blockId: "block:spawned-worker" }, env).some((a) => a.alias === "worker"));

    const closed = await closeLeasedPanes(rex, { blockIds: ["@worker"], env });
    assert.deepEqual(closed.closedBlocks, ["block:spawned-worker"]);
    assert.deepEqual(rex.closedBlocks, ["block:spawned-worker"]);
    assert.equal(listPaneAliases({ blockId: "block:spawned-worker" }, env).length, 0);

    assert.equal(await removePaneAlias("@reviewer", { serverInstanceId: rex.who.instance_id }, env), true);
    assert.equal(await removePaneAlias("@reviewer", { serverInstanceId: rex.who.instance_id }, env), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Cross-host Rex: --server forwarding, multi-host discovery isolation, remote peek/ask/spawn, and persisted readOnlyMode", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-host-"));
  const stateDir = join(tmp, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    // 1. Verify CliRexClient forwards `--server <host>` for regular commands and omits it for `hosts --json`.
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
  console.log(JSON.stringify({ instance_id: "inst-remote", host_id: "host-remote", rex_version: "1.0.2" }));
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
    const cliLocal = new CliRexClient({ binaryPath: fakeRexBin, server: "local" });
    assert.equal(cliLocal.server, undefined);

    // 2. Multi-host discovery aggregates local + remote and isolates unreachable hosts with secret redaction.
    const localRex = new MockRexServer();
    const remoteRex = new MockRexServer({ server: "mac-mini" });
    const cwd = process.cwd();
    attachClaudePane(localRex, { blockId: "block:caller", windowId: "window:caller", pid: 1001, cwd });
    attachClaudePane(remoteRex, {
      blockId: "block:remote-claude",
      windowId: "window:remote-1",
      pid: 9001,
      cwd: "/srv/remote/project",
      screen: "Remote GPU training epoch 4 complete.\n❯ ",
    });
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

    const registry = new AdapterRegistry();
    const multi = discoverAgentsAcrossHosts(localRex, registry, { env });
    assert.equal(multi.hostResults.length, 2);
    assert.equal(multi.hostErrors.length, 1);
    assert.equal(multi.hostErrors[0]?.host, "offline-box");
    assert.ok(!multi.hostErrors[0]?.error.includes("sk-ant-api03"));
    const remoteAgent = multi.agents.find((a) => a.blockId === "block:remote-claude");
    assert.ok(remoteAgent);
    assert.equal(remoteAgent.server, "mac-mini");
    assert.equal(remoteAgent.isReadyToReceive, true);

    // 3. Remote peek automatically enables screen capture fallback without requiring --allow-screen.
    const peeked = peekPeer(remoteRex, registry, { target: "block:remote-claude", env });
    assert.equal(peeked.server, "mac-mini");
    assert.equal(peeked.fidelity, "screen_advisory");
    assert.match(peeked.framedOutput, /Remote GPU training epoch 4 complete/);

    // 4. Remote ask omits local replyFilePath, completes via screen_advisory sentinel, and persists readOnlyMode + server.
    let capturedEnvelope = "";
    remoteRex.onSubmit = (blockId, text) => {
      capturedEnvelope = text;
      const reqMatch = text.match(/request_id=([0-9a-f]+)/);
      const reqId = reqMatch?.[1] ?? "";
      remoteRex.screens.set(
        blockId,
        `${text}\n\nRemote validation passed: accuracy 94.2%.\n${buildReplySentinel(reqId)}\n❯ `,
      );
    };
    const remoteAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Report accuracy",
      readOnly: false,
      waitReplyMs: 6000,
      env,
    });
    assert.equal(remoteAsk.status, "completed");
    assert.equal(remoteAsk.fidelity, "screen_advisory");
    assert.equal(remoteAsk.readOnlyMode, "off");
    assert.ok(!capturedEnvelope.includes(join(stateDir, "replies")));
    assert.match(remoteAsk.replyMarkdown ?? "", /accuracy 94\.2%/);

    // Verify getPeerRequestResult & waitForPeerRequest preserve readOnlyMode="off" instead of hardcoding "advisory"!
    const fetched = getPeerRequestResult(remoteAsk.requestId, { env });
    assert.equal(fetched.readOnlyMode, "off");
    assert.equal(fetched.status, "completed");
    const waited = await waitForPeerRequest(localRex, registry, remoteAsk.requestId, { env });
    assert.equal(waited.readOnlyMode, "off");

    // Verify noWait on remote includes `--host mac-mini` in resumeCommand and waitForPeerRequest auto-routes via forServer!
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nAsync remote answer.\n${buildReplySentinel(reqId)}\n❯ `);
    };
    const noWaitAsk = await askPeer(remoteRex, registry, {
      target: "block:remote-claude",
      prompt: "Async check",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(noWaitAsk.status, "delivered");
    assert.equal(noWaitAsk.readOnlyMode, "advisory");
    assert.match(noWaitAsk.resumeCommand ?? "", /--host mac-mini/);
    const resumed = await waitForPeerRequest(localRex, registry, noWaitAsk.requestId, {
      waitMs: 6000,
      env,
    });
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.readOnlyMode, "advisory");
    assert.match(resumed.replyMarkdown ?? "", /Async remote answer/);

    // 5. Remote spawn uses login shell + portable binary even when the harness binary isn't installed locally!
    const remoteOnlyAdapter: HarnessAdapter = {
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
      resolveBinary: () => null, // NOT installed locally!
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
      buildInteractiveLaunch(launchOpts) {
        const bin = this.resolveBinary(launchOpts.env);
        if (!bin) throw new Error("claude missing");
        return {
          command: [bin.executable, "--permission-mode", "plan"],
          readOnlyEnforced: true,
          subagentPolicyEnforced: false,
        };
      },
    };
    const remoteOnlyReg = new AdapterRegistry([remoteOnlyAdapter], {
      loadUserDeclarative: false,
    });
    remoteRex.onOpenWindow = () => {
      attachClaudePane(remoteRex, {
        blockId: "block:remote-spawn-1",
        windowId: "window:remote-spawn",
        pid: 44444,
        cwd: "/srv/nonexistent-locally",
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:remote-spawn", block_ids: ["block:remote-spawn-1"] };
    };
    const remoteSpawned = await spawnPeerInRex(remoteRex, remoteOnlyReg, {
      harness: "claude",
      alias: "@gpu-peer",
      cwd: "/srv/nonexistent-locally",
      permissionProfile: "read-only",
      env,
    });
    assert.equal(remoteSpawned.server, "mac-mini");
    assert.equal(remoteSpawned.alias, "gpu-peer");
    assert.equal(remoteRex.openedWindows[0]?.useLoginShell, true);
    assert.deepEqual(remoteRex.openedWindows[0]?.command, ["claude", "--permission-mode", "plan"]);

    // Verify local enforced_by_lease readOnlyMode is also persisted and restored via getPeerRequestResult!
    const localLease = await createPreSpawnLease(
      {
        hostId: localRex.who.host_id,
        serverInstanceId: localRex.who.instance_id,
        sessionId: "session:1",
        harness: "claude",
        cwd,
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

    // Remote fanout does not require local binary installation.
    let spawnCount = 0;
    remoteRex.onOpenWindow = () => {
      const id = `block:rf-${++spawnCount}`;
      attachClaudePane(remoteRex, {
        blockId: id,
        windowId: "window:rf",
        pid: 55000 + spawnCount,
        cwd: "/srv/remote-repo",
        state: "idle",
        screen: "❯ ",
      });
      return { window_id: "window:rf", block_ids: [id] };
    };
    remoteRex.onSubmit = (blockId, text) => {
      const reqId = text.match(/request_id=([0-9a-f]+)/)?.[1] ?? "";
      remoteRex.screens.set(blockId, `${text}\n\nRemote fanout reply.\n${buildReplySentinel(reqId)}\n❯ `);
    };
    const rf = await fanoutPeers(remoteRex, remoteOnlyReg, {
      harnesses: ["claude"],
      prompt: "Remote fanout check",
      cwd: "/srv/remote-repo",
      timeoutMs: 6000,
      env,
    });
    assert.equal(rf.results[0]?.ok, true);
    assert.match(rf.results[0]?.replyMarkdown ?? "", /Remote fanout reply/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP server: JSON-RPC 2.0 dispatcher, 11 tools, single-host validation, redaction, and real stdio CLI framing", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-mcp-"));
  const stateDir = join(tmp, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    const snippet = buildMcpClientConfigSnippet();
    assert.deepEqual(snippet, {
      mcpServers: { "rex-agents": { command: "rex-agents", args: ["mcp"] } },
    });

    const localRex = new MockRexServer();
    const cwd = process.cwd();
    attachClaudePane(localRex, { blockId: "block:caller", windowId: "window:caller", pid: 1001, cwd });
    attachClaudePane(localRex, {
      blockId: "block:peer-mcp",
      windowId: "window:peer",
      pid: 2002,
      cwd,
      screen: "MCP peer output\n❯ ",
    });

    const registry = new AdapterRegistry();
    const dispatch = createMcpDispatcher({
      registry,
      getRex: (srv) => (srv ? localRex.forServer(srv) : localRex),
      version: "0.3.0-test",
      env,
    });

    // 1. Handshake, ping, and notification silence.
    const init = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");
    assert.equal((init?.result as { serverInfo: { version: string } }).serverInfo.version, "0.3.0-test");

    assert.equal(await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    const ping = await dispatch({ jsonrpc: "2.0", id: 2, method: "ping" });
    assert.deepEqual(ping?.result, {});

    // 2. tools/list exposes all 11 tools.
    const listTools = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = (listTools?.result as { tools: typeof MCP_TOOLS }).tools;
    assert.equal(tools.length, 11);

    // 3. manage_alias -> list_agents -> peek_agent by @alias.
    const setAlias = await dispatch({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "manage_alias",
        arguments: { action: "set", alias: "@reviewer", target: "block:peer-mcp" },
      },
    });
    assert.equal((setAlias?.result as { isError: boolean }).isError, false);

    const listed = await dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_agents", arguments: {} },
    });
    const listPayload = JSON.parse(
      (listed?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { agents: Array<{ blockId: string; aliases: string[] }> };
    assert.deepEqual(
      listPayload.agents.find((a) => a.blockId === "block:peer-mcp")?.aliases,
      ["reviewer"],
    );

    const peeked = await dispatch({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "peek_agent", arguments: { target: "@reviewer", allow_screen: true } },
    });
    assert.equal((peeked?.result as { isError: boolean }).isError, false);
    assert.match(
      (peeked?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /MCP peer output/,
    );

    // 4. Rejects host="all" on single-host tools and redacts secrets in error text.
    const badHost = await dispatch({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "peek_agent", arguments: { target: "@reviewer", host: "all" } },
    });
    assert.equal((badHost?.result as { isError: boolean }).isError, true);
    assert.match(
      (badHost?.result as { content: Array<{ text: string }> }).content[0]!.text,
      /one Rex server at a time/,
    );

    const badCombo = await dispatch({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "ask_agent",
        arguments: { target: "new:claude", prompt: "hi", dangerous: true, read_only: true },
      },
    });
    assert.equal((badCombo?.result as { isError: boolean }).isError, true);

    const unknownMethod = await dispatch({ jsonrpc: "2.0", id: 9, method: "nope/method" });
    assert.equal(unknownMethod?.error?.code, -32601);

    // 5. Real spawned CLI `node dist/src/cli.js mcp` over stdio pipes emits pure JSON-RPC lines.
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
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_adapters", arguments: {} } }),
          "{not-valid-json",
        ].join("\n") + "\n",
      );
      child.stdin.end();
    });

    // 4 responses (notification produces zero output; malformed JSON produces -32700 parse error).
    assert.equal(lines.length, 4);
    const parsedLines = lines.map((l) => JSON.parse(l) as { id: number | null; result?: unknown; error?: { code: number } });
    assert.equal(parsedLines[0]?.id, 1);
    assert.equal((parsedLines[1]?.result as { tools: unknown[] }).tools.length, 11);
    assert.equal((parsedLines[2]?.result as { isError: boolean }).isError, false);
    assert.equal(parsedLines[3]?.error?.code, -32700);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
