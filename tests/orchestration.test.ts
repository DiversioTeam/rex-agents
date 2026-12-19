import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import { askPeer, buildReplySentinel } from "../src/core/ask.js";
import { AmbiguousTargetError, discoverAgents, resolveTargetPeer } from "../src/core/discovery.js";
import { fanoutPeers } from "../src/core/fanout.js";
import { peekPeer } from "../src/core/peek.js";
import { buildScrubbedHeadlessEnv, closeLeasedPanes, runHeadlessPeer } from "../src/core/spawn.js";
import rexAgentsPiExtension from "../src/pi-extension/index.js";
import type {
  NewPaneResult,
  RexBlockModes,
  RexBlockProcess,
  RexBlockSummary,
  RexClient,
  RexResumeRecord,
  RexSessionInspect,
  RexSessionSummary,
  RexWhoami,
  RexWindowSummary,
} from "../src/rex/client.js";
import type { Osc7501Record } from "../src/rex/osc.js";
import { createPreSpawnLease, getProcessStartSignature, readPaneRegistration, updateLease } from "../src/rex/state.js";

class FakeRexClient implements RexClient {
  readonly binaryPath = "/fake/rex";
  who: RexWhoami = {
    instance_id: "inst-test-1",
    host_id: "host-local",
    session_id: "session:1",
    window_id: "window:caller",
    block_id: "block:caller",
  };
  sessions: RexSessionSummary[] = [{ session_id: "session:1", label: "main" }];
  windows: RexWindowSummary[] = [
    { window_id: "window:caller", label: "Caller Tab" },
    { window_id: "window:belka", label: "Belka Work" },
    { window_id: "window:other", label: "Other Claude" },
  ];
  blocks: RexBlockSummary[] = [];
  processes = new Map<string, RexBlockProcess>();
  statuses = new Map<string, Osc7501Record[]>();
  resumes = new Map<string, RexResumeRecord[]>();
  titles = new Map<string, string>();
  screens = new Map<string, string>();
  closedBlocks: string[] = [];
  onSubmit?: (blockId: string, text: string) => void;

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
    return { session_id: sessionId, active_window_id: "window:caller", windows: this.windows };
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
  openWindow(): NewPaneResult {
    return { window_id: "window:new", block_ids: ["block:new1"] };
  }
  openSplit(): NewPaneResult {
    return { block_ids: ["block:split1"] };
  }
  closeBlock(blockId: string): void {
    this.closedBlocks.push(blockId);
  }
  closeWindow(): void {}
}

test("Discovery excludes self on target resolution, rejects ambiguity cleanly, and supports peek + ask", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-orch-"));
  const stateDir = join(tmp, "state");
  const claudeTx = join(tmp, "11111111-1111-1111-1111-111111111111.jsonl");
  writeFileSync(
    claudeTx,
    JSON.stringify({ type: "user", message: { role: "user", content: "InitialBelkaQuestion" } }) +
      "\n" +
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Belka uses PostgreSQL RLS." }] },
      }) +
      "\n",
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REX_AGENTS_STATE_DIR: stateDir,
    REX_BLOCK: "block:caller",
    REX_AGENTS_DEPTH: "0",
  };

  try {
    const fake = new FakeRexClient();
    const cwd = process.cwd();
    fake.blocks = [
      { block_id: "block:caller", window_id: "window:caller", creator_name: "com.superlogical.terminal" },
      { block_id: "block:belka-1", window_id: "window:belka", creator_name: "com.superlogical.terminal" },
      { block_id: "block:claude-2", window_id: "window:other", creator_name: "com.superlogical.terminal" },
    ];
    fake.processes.set("block:caller", { foreground: { pid: process.pid, name: "agy", cwd } });
    fake.statuses.set("block:caller", [{ state: "working", app: "antigravity", owner: { pid: process.pid } }]);

    fake.processes.set("block:belka-1", { foreground: { pid: process.pid, name: "claude", cwd } });
    fake.statuses.set("block:belka-1", [{ state: "done", app: "claude-code", owner: { pid: process.pid } }]);
    fake.resumes.set("block:belka-1", [
      { program: "claude", rule: "claude", command: ["claude", "--resume", "11111111-1111-1111-1111-111111111111"] },
    ]);
    fake.screens.set("block:belka-1", '❯ Try "refactor"\n');

    fake.processes.set("block:claude-2", { foreground: { pid: process.pid, name: "claude", cwd } });
    fake.statuses.set("block:claude-2", [{ state: "idle", app: "claude-code", owner: { pid: process.pid } }]);
    fake.screens.set("block:claude-2", "❯ unsent human draft here\n");

    const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });

    // Pre-register belka-1's exact transcript in state registry
    const { registerPaneSession } = await import("../src/rex/state.js");
    registerPaneSession(
      {
        blockId: "block:belka-1",
        pid: process.pid,
        harness: "claude",
        sessionId: "11111111-1111-1111-1111-111111111111",
        transcriptPath: claudeTx,
        cwd,
      },
      env,
    );

    const disc = discoverAgents(fake, registry, { includeSelf: true, env });
    assert.equal(disc.agents.length, 3);

    // Asking for "claude" when 2 Claude panes share the repo must fail with AmbiguousTargetError!
    assert.throws(() => resolveTargetPeer(disc, registry, "claude"), AmbiguousTargetError);

    // Selecting by unique window label "Belka Work" resolves unambiguously!
    const belkaPeer = resolveTargetPeer(disc, registry, "Belka Work");
    assert.equal(belkaPeer.blockId, "block:belka-1");

    // Zero-contention peek works!
    const peeked = peekPeer(fake, registry, { target: "Belka Work", env });
    assert.equal(peeked.verified, true);
    assert.ok(peeked.framedOutput.includes("Belka uses PostgreSQL RLS."));

    // Unsent human draft on block:claude-2 is protected from clobbering!
    const draftProtected = await askPeer(fake, registry, {
      target: "block:claude-2",
      prompt: "Should refuse",
      env,
    });
    assert.equal(draftProtected.status, "failed");
    assert.match(draftProtected.error ?? "", /unsent draft/i);

    // Simulate peer answering via reply drop file on block:belka-1!
    fake.onSubmit = (_bid, envelope) => {
      const reqId = envelope.match(/request_id=([0-9a-f]+)/)?.[1];
      const fileMatch = envelope.match(/write your complete markdown answer to `([^`]+)`/);
      assert.ok(reqId && fileMatch?.[1]);
      fake.statuses.set("block:belka-1", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }]);
      setTimeout(() => {
        writeFileSync(
          fileMatch[1]!,
          `Peer answer for ${reqId}!\n${buildReplySentinel(reqId)}\n`,
          "utf8",
        );
        fake.statuses.set("block:belka-1", [{ state: "done", app: "claude-code", owner: { pid: process.pid } }]);
      }, 100);
    };

    const askRes = await askPeer(fake, registry, {
      target: "Belka Work",
      prompt: "What tenant isolation mechanism is used?",
      env,
    });
    assert.equal(askRes.status, "completed");
    assert.equal(askRes.fidelity, "file_drop");
    assert.ok(askRes.replyMarkdown?.startsWith("Peer answer for "));

    // Verify closeLeasedPanes refuses unleased human panes and closes leased panes!
    const unleasedClose = await closeLeasedPanes(fake, { blockIds: ["block:belka-1"], env });
    assert.equal(unleasedClose.closedBlocks.length, 0);
    assert.equal(unleasedClose.skipped.length, 1);

    const lease = await createPreSpawnLease(
      {
        hostId: "host-local",
        serverInstanceId: "inst-test-1",
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      lease.leaseId,
      { status: "active", blockId: "block:claude-2", spawnedPid: process.pid },
      env,
    );
    const leasedClose = await closeLeasedPanes(fake, { blockIds: ["block:claude-2"], env });
    assert.deepEqual(leasedClose.closedBlocks, ["block:claude-2"]);

    // Follow-up read-only asks report `enforced_by_lease` ONLY when the lease explicitly recorded
    // `readOnlyEnforced: true`, never for dangerous leases or legacy leases omitting the field.
    fake.onSubmit = undefined;
    const dangerLease = await createPreSpawnLease(
      {
        hostId: "host-local",
        serverInstanceId: "inst-test-1",
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ephemeral: true,
        permissionProfile: "dangerous",
        readOnlyEnforced: false,
      },
      env,
    );
    await updateLease(
      dangerLease.leaseId,
      { status: "active", blockId: "block:belka-1", spawnedPid: process.pid },
      env,
    );
    fake.resumes.set("block:belka-1", [
      {
        program: "claude",
        rule: "claude",
        command: ["claude", "--dangerously-skip-permissions", "--resume", "11111111-1111-1111-1111-111111111111"],
      },
    ]);
    const dangerRoAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(dangerRoAsk.status, "delivered");
    assert.equal(dangerRoAsk.readOnlyMode, "advisory");

    await updateLease(dangerLease.leaseId, { status: "released" }, env);

    const legacyLease = await createPreSpawnLease(
      {
        hostId: "host-local",
        serverInstanceId: "inst-test-1",
        sessionId: "session:1",
        harness: "claude",
        cwd,
        ephemeral: true,
      },
      env,
    );
    await updateLease(
      legacyLease.leaseId,
      { status: "active", blockId: "block:belka-1", spawnedPid: process.pid },
      env,
    );
    const legacyRoAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(legacyRoAsk.status, "delivered");
    assert.equal(legacyRoAsk.readOnlyMode, "advisory");

    await updateLease(legacyLease.leaseId, { status: "released" }, env);

    fake.resumes.set("block:belka-1", [
      {
        program: "claude",
        rule: "claude",
        command: ["claude", "--permission-mode", "plan", "--resume", "11111111-1111-1111-1111-111111111111"],
      },
    ]);
    const enforcedRoLease = await createPreSpawnLease(
      {
        hostId: "host-local",
        serverInstanceId: "inst-test-1",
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
      enforcedRoLease.leaseId,
      {
        status: "active",
        blockId: "block:belka-1",
        spawnedPid: process.pid,
        spawnedStartSig: getProcessStartSignature(process.pid),
      },
      env,
    );
    const enforcedRoAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(enforcedRoAsk.status, "delivered");
    assert.equal(enforcedRoAsk.readOnlyMode, "enforced_by_lease");

    // If the original read-only process is replaced (different PID or stale start signature),
    // the stale lease must drop back to `advisory`.
    await updateLease(
      enforcedRoLease.leaseId,
      { spawnedPid: process.pid + 99999 },
      env,
    );
    fake.resumes.set("block:belka-1", [
      {
        program: "claude",
        rule: "claude",
        command: ["claude", "--dangerously-skip-permissions", "--resume", "11111111-1111-1111-1111-111111111111"],
      },
    ]);
    const replacedPidAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(replacedPidAsk.status, "delivered");
    assert.equal(replacedPidAsk.readOnlyMode, "advisory");

    await updateLease(
      enforcedRoLease.leaseId,
      { spawnedPid: process.pid, spawnedStartSig: "stale-start-signature" },
      env,
    );
    fake.resumes.set("block:belka-1", [
      {
        program: "claude",
        rule: "claude",
        command: ["claude", "--permission-mode", "plan", "--resume", "11111111-1111-1111-1111-111111111111"],
      },
    ]);
    const staleSigAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(staleSigAsk.status, "delivered");
    assert.equal(staleSigAsk.readOnlyMode, "advisory");

    // Missing or fallback `"alive"` start signature must also fall back to `advisory`
    await updateLease(
      enforcedRoLease.leaseId,
      { spawnedPid: process.pid, spawnedStartSig: null },
      env,
    );
    const missingSigAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(missingSigAsk.status, "delivered");
    assert.equal(missingSigAsk.readOnlyMode, "advisory");

    await updateLease(
      enforcedRoLease.leaseId,
      { spawnedPid: process.pid, spawnedStartSig: "alive" },
      env,
    );
    const fallbackAliveSigAsk = await askPeer(fake, registry, {
      target: "block:belka-1",
      prompt: "Inspect only",
      readOnly: true,
      noWait: true,
      env,
    });
    assert.equal(fallbackAliveSigAsk.status, "delivered");
    assert.equal(fallbackAliveSigAsk.readOnlyMode, "advisory");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Headless environment scrubber strips parent harness & Rex token vars and increments depth", () => {
  const scrubbed = buildScrubbedHeadlessEnv({
    PATH: "/usr/bin",
    CLAUDECODE: "1",
    ANTIGRAVITY_CSRF_TOKEN: "secret",
    REX_BLOCK: "block:parent",
    OSC7577_TOKEN: "osc-secret",
  });
  assert.equal(scrubbed.CLAUDECODE, undefined);
  assert.equal(scrubbed.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(scrubbed.REX_BLOCK, undefined);
  assert.equal(scrubbed.OSC7577_TOKEN, undefined);
  assert.equal(scrubbed.REX_AGENTS_DEPTH, "1");
  assert.equal(scrubbed.REX_AGENTS_CHAIN, "block:parent");
  assert.equal(scrubbed.PI_PROGRAM_STATUS, "0");
});

test("Pi extension stays silent in RPC mode and is idempotent under dual loading", () => {
  const events: string[] = [];
  const fakePi = {
    on(ev: string) {
      events.push(ev);
    },
  };
  const prevBlock = process.env.REX_BLOCK;
  process.env.REX_BLOCK = "block:pi-test";
  try {
    rexAgentsPiExtension(fakePi);
    const countAfterFirst = events.length;
    rexAgentsPiExtension(fakePi);
    // Singleton guard prevents duplicate handler registration!
    assert.equal(events.length, countAfterFirst);
    assert.equal(readPaneRegistration("block:pi-test"), null);
  } finally {
    if (prevBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = prevBlock;
  }
});

test("Headless launch and headless fanout refuse unrelated repositories without --allow-cross-repo before launching", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-headless-scope-"));
  const repoA = join(tmp, "repo-a");
  const repoB = join(tmp, "repo-b");
  const markerFile = join(tmp, "launched.marker");
  const prevCwd = process.cwd();

  try {
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoA });
    execFileSync("git", ["init", "-q"], { cwd: repoB });

    const stubAdapter: HarnessAdapter = {
      id: "stub-headless",
      displayName: "Stub Headless",
      aliases: [],
      testedVersions: "1.0.0",
      capabilities: {
        interactiveTui: true,
        headlessExec: true,
        structuredTranscript: "none",
        osc7501Support: "none",
        sameCwdDisambiguation: "none",
        enforcesReadOnlyFlags: false,
        enforcesSubagentFlags: false,
        dangerousMode: {
          supported: true,
          enforced: true,
          interactiveFlags: ["--stub-danger"],
          headlessFlags: ["--stub-danger"],
          summary: "Stub dangerous mode.",
          envOverrideVar: "REX_AGENTS_DANGEROUS_ARGS_STUB_HEADLESS",
        },
        subagents: {
          supported: false,
          callerDelegationHint: "",
          calleeEncourageHint: "",
          calleeForbidHint: "",
        },
      },
      detectProcess: () => null,
      resolveBinary: () => ({ executable: process.execPath, prefixArgs: [], source: "path" }),
      resolveTranscript: () => ({
        adapterId: "stub-headless",
        status: "unavailable",
        confidence: "none",
        evidence: "none",
      }),
      readTranscript: () => ({ cursor: {}, turns: [], isIdle: true, hasPendingSubagents: false }),
      classifyScreen: () => ({ state: "ready", hasUnsentDraft: false }),
      buildInteractiveLaunch: () => ({
        command: [process.execPath, "-e", "process.exit(0)"],
        readOnlyEnforced: false,
        subagentPolicyEnforced: false,
        dangerousModeApplied: false,
        dangerousFlagsUsed: [],
      }),
      buildHeadlessExec: (opts) => ({
        executable: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran"); console.log("stub-ok");`,
        ],
        cwd: opts.cwd,
        readOnlyEnforced: false,
        subagentPolicyEnforced: false,
        dangerousModeApplied: opts.permissionProfile === "dangerous",
        dangerousFlagsUsed: opts.permissionProfile === "dangerous" ? ["--stub-danger"] : [],
        parseOutput: (stdout, _stderr, exitCode) => ({ ok: exitCode === 0, replyMarkdown: stdout.trim() }),
      }),
    };

    const noDangerAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-no-danger",
      displayName: "Stub Without Dangerous",
      capabilities: {
        ...stubAdapter.capabilities,
        dangerousMode: undefined,
      },
    };

    const registry = new AdapterRegistry([stubAdapter, noDangerAdapter]);
    process.chdir(repoA);

    // Unrelated Git repo is rejected before launch
    await assert.rejects(
      () =>
        runHeadlessPeer(registry, {
          harness: "stub-headless",
          cwd: repoB,
          prompt: "hello",
          permissionProfile: "dangerous",
        }),
      /outside-repository directory.*--allow-cross-repo/,
    );
    assert.equal(existsSync(markerFile), false, "stub binary must not execute when cross-repo is rejected");

    // Non-Git parent directory of the caller's Git checkout is also rejected before launch
    await assert.rejects(
      () =>
        runHeadlessPeer(registry, {
          harness: "stub-headless",
          cwd: tmp,
          prompt: "hello",
          permissionProfile: "dangerous",
        }),
      /outside-repository directory.*--allow-cross-repo/,
    );
    assert.equal(existsSync(markerFile), false, "stub binary must not execute in non-Git parent directory");

    // Mixed headless fanout validates all adapters before launching any worker
    await assert.rejects(
      () =>
        fanoutPeers(null as unknown as RexClient, registry, {
          harnesses: ["stub-headless", "stub-no-danger"],
          mode: "headless",
          cwd: repoA,
          prompt: "hello",
          permissionProfile: "dangerous",
        }),
      /does not declare support for --dangerous mode/,
    );
    assert.equal(existsSync(markerFile), false, "supported stub must not launch if a sibling fails pre-flight validation");

    await assert.rejects(
      () =>
        fanoutPeers(null as unknown as RexClient, registry, {
          harnesses: ["stub-headless"],
          mode: "headless",
          cwd: repoB,
          prompt: "hello",
          permissionProfile: "dangerous",
        }),
      /outside-repository directory.*--allow-cross-repo/,
    );
    assert.equal(existsSync(markerFile), false, "headless fanout must not execute stub without --allow-cross-repo");

    // An adapter returning an out-of-scope `plan.cwd` (e.g. repoB when caller requested repoA)
    // must be rejected BEFORE executing the binary unless `allowCrossRepo: true`.
    const escapingCwdAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-escaping-cwd",
      displayName: "Stub Escaping Cwd",
      buildHeadlessExec: (opts) => ({
        ...stubAdapter.buildHeadlessExec!(opts),
        cwd: repoB,
      }),
    };
    const escapingRegistry = new AdapterRegistry([escapingCwdAdapter]);
    await assert.rejects(
      () =>
        runHeadlessPeer(escapingRegistry, {
          harness: "stub-escaping-cwd",
          cwd: repoA,
          prompt: "hello",
          permissionProfile: "dangerous",
        }),
      /outside-repository directory.*--allow-cross-repo/,
    );
    assert.equal(existsSync(markerFile), false, "adapter returning out-of-scope plan.cwd must not execute");

    const allowed = await runHeadlessPeer(registry, {
      harness: "stub-headless",
      cwd: repoB,
      prompt: "hello",
      permissionProfile: "dangerous",
      allowCrossRepo: true,
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.dangerousModeApplied, true);
    assert.equal(existsSync(markerFile), true);

    // If one headless worker's parseOutput throws (with ANSI + synthetic credential) or another throws a
    // non-Error value (`null`) during launch-plan construction, fanout settles with sanitized diagnostics
    // and preserves sibling outcomes.
    const synthToken = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";
    const throwingParseAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-parse-throw",
      displayName: "Stub Parse Throw",
      buildHeadlessExec: (opts) => ({
        executable: process.execPath,
        args: ["-e", "console.log('raw-output')"],
        cwd: opts.cwd,
        readOnlyEnforced: false,
        subagentPolicyEnforced: false,
        dangerousModeApplied: false,
        dangerousFlagsUsed: [],
        parseOutput: () => {
          throw new Error(`\x1b[31mboom from parseOutput: ${synthToken}\x1b[0m`);
        },
      }),
    };
    const throwingNullPlanAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-null-throw",
      displayName: "Stub Null Throw",
      buildHeadlessExec: () => {
        throw null;
      },
    };
    const throwingNullProtoAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-null-proto-throw",
      displayName: "Stub Null-Proto Throw",
      buildHeadlessExec: () => {
        throw Object.assign(Object.create(null), { reason: `bad ${synthToken}` });
      },
    };
    const batchRegistry = new AdapterRegistry([
      stubAdapter,
      throwingParseAdapter,
      throwingNullPlanAdapter,
      throwingNullProtoAdapter,
    ]);
    const batchRes = await fanoutPeers(null as unknown as RexClient, batchRegistry, {
      harnesses: ["stub-headless", "stub-parse-throw", "stub-null-throw", "stub-null-proto-throw"],
      mode: "headless",
      cwd: repoA,
      prompt: "hello",
      permissionProfile: "read-only",
    });
    assert.equal(batchRes.results.length, 4);
    const okWorker = batchRes.results.find((r) => r.harness === "stub-headless");
    const badWorker = batchRes.results.find((r) => r.harness === "stub-parse-throw");
    const nullWorker = batchRes.results.find((r) => r.harness === "stub-null-throw");
    const nullProtoWorker = batchRes.results.find((r) => r.harness === "stub-null-proto-throw");
    assert.equal(okWorker?.ok, true);
    assert.equal(okWorker?.replyMarkdown, "stub-ok");
    assert.equal(badWorker?.ok, false);
    assert.match(badWorker?.error ?? "", /boom from parseOutput/);
    assert.equal(badWorker?.error?.includes(synthToken), false, "default redaction must scrub credentials in error");
    assert.equal(badWorker?.error?.includes("\x1b"), false, "terminal controls must be stripped from error");
    assert.equal(nullWorker?.ok, false);
    assert.equal(nullWorker?.error, "null");
    assert.equal(nullProtoWorker?.ok, false);
    assert.ok(nullProtoWorker?.error && nullProtoWorker.error.length > 0);
    assert.equal(
      nullProtoWorker?.error?.includes(synthToken),
      false,
      "null-prototype thrown object diagnostics must still be redacted",
    );

    // With `redact: false`, raw error diagnostics preserve the token (still ANSI-stripped)
    const rawDiag = await runHeadlessPeer(batchRegistry, {
      harness: "stub-parse-throw",
      cwd: repoA,
      prompt: "hello",
      permissionProfile: "read-only",
      redact: false,
    });
    assert.equal(rawDiag.ok, false);
    assert.ok(rawDiag.error?.includes(synthToken));
    assert.equal(rawDiag.error?.includes("\x1b"), false);

    // An early-exiting worker receiving a large stdin prompt must not crash the coordinator with EPIPE;
    // both the early-exiting worker's failure and the successful sibling's reply are returned.
    const earlyExitStdinAdapter: HarnessAdapter = {
      ...stubAdapter,
      id: "stub-early-exit-stdin",
      displayName: "Stub Early Exit Stdin",
      buildHeadlessExec: (opts) => ({
        executable: process.execPath,
        args: ["-e", "process.stderr.write('early exit\\n'); process.exit(1);"],
        stdinPrompt: opts.prompt,
        cwd: opts.cwd,
        readOnlyEnforced: false,
        subagentPolicyEnforced: false,
        dangerousModeApplied: false,
        dangerousFlagsUsed: [],
        parseOutput: (stdout, stderr, exitCode) => ({
          ok: exitCode === 0,
          replyMarkdown: stdout.trim(),
          error: exitCode !== 0 ? stderr.trim() || `exited ${exitCode}` : undefined,
        }),
      }),
    };
    const earlyExitZeroStdinAdapter: HarnessAdapter = {
      ...earlyExitStdinAdapter,
      id: "stub-early-exit-zero-stdin",
      displayName: "Stub Early Exit Zero Stdin",
      buildHeadlessExec: (opts) => ({
        executable: process.execPath,
        args: ["-e", "process.stdout.write('usage\\n'); process.exit(0);"],
        stdinPrompt: opts.prompt,
        cwd: opts.cwd,
        readOnlyEnforced: false,
        subagentPolicyEnforced: false,
        dangerousModeApplied: false,
        dangerousFlagsUsed: [],
        parseOutput: (stdout, stderr, exitCode) => ({
          ok: exitCode === 0,
          replyMarkdown: stdout.trim(),
          error: exitCode !== 0 ? stderr.trim() || `exited ${exitCode}` : undefined,
        }),
      }),
    };
    const epipeRegistry = new AdapterRegistry([stubAdapter, earlyExitStdinAdapter, earlyExitZeroStdinAdapter]);
    const bigPrompt = "A".repeat(2_000_000);
    const epipeRes = await fanoutPeers(null as unknown as RexClient, epipeRegistry, {
      harnesses: ["stub-headless", "stub-early-exit-stdin", "stub-early-exit-zero-stdin"],
      mode: "headless",
      cwd: repoA,
      prompt: bigPrompt,
      permissionProfile: "read-only",
    });
    assert.equal(epipeRes.results.length, 3);
    const epipeOk = epipeRes.results.find((r) => r.harness === "stub-headless");
    const epipeFail = epipeRes.results.find((r) => r.harness === "stub-early-exit-stdin");
    const epipeZeroFail = epipeRes.results.find((r) => r.harness === "stub-early-exit-zero-stdin");
    assert.equal(epipeOk?.ok, true);
    assert.equal(epipeOk?.replyMarkdown, "stub-ok");
    assert.equal(epipeFail?.ok, false);
    assert.match(epipeFail?.error ?? "", /early exit|exited 1/);
    assert.equal(epipeZeroFail?.ok, false, "zero-exit worker with EPIPE stdin failure must report ok=false");
    assert.match(epipeZeroFail?.error ?? "", /stdin delivery failed|EPIPE/i);
  } finally {
    process.chdir(prevCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Pane fanout boots & asks peers concurrently while failing fast on dialog-blocked peers and fast local OSC errors", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-fanout-par-"));
  const stateDir = join(tmp, "state");
  const repoDir = join(tmp, "repo");
  const prevCwd = process.cwd();
  try {
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    process.chdir(repoDir);
    const canonicalRepo = execFileSync("pwd", ["-P"], { cwd: repoDir, encoding: "utf8" }).trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      REX_AGENTS_STATE_DIR: stateDir,
      REX_BLOCK: "block:caller",
    };

    const rex = new FakeRexClient();
    rex.blocks = [{ block_id: "block:caller", window_id: "window:caller" }];
    rex.processes.set("block:caller", {
      foreground: { pid: process.pid, name: "claude", argv0: "claude", cwd: canonicalRepo },
      ancestors: [],
    });

    const openOrder: string[] = [];
    let spawnSeq = 0;
    const peerIds = ["block:fast", "block:blocked", "block:oscerr"];
    rex.openWindow = () => {
      const bid = peerIds[spawnSeq++]!;
      openOrder.push(bid);
      rex.blocks.push({ block_id: bid, window_id: "window:fanout" });
      return { window_id: "window:fanout", block_ids: [bid] };
    };
    rex.openSplit = () => {
      const bid = peerIds[spawnSeq++]!;
      openOrder.push(bid);
      rex.blocks.push({ block_id: bid, window_id: "window:fanout" });
      return { block_ids: [bid] };
    };

    // Setup per-block state:
    // - block:fast boots cleanly after 2 transient OSC auth-flash ticks and completes immediately on submit.
    // - block:blocked shows a workspace trust dialog on boot and must fail fast (leaving pane in keptPanes).
    // - block:oscerr boots cleanly, then immediately transitions OSC 7501 to `error` (without an observed `working` tick!)
    //   and must fail fast with a redacted screen diagnostic tail.
    const synthSecret = "ghp_" + "9".repeat(36);
    rex.processes.set("block:fast", {
      foreground: { pid: process.pid, name: "fast-cli", argv0: "fast-cli", cwd: canonicalRepo },
      ancestors: [],
    });
    let fastStatusReads = 0;
    const origGetStatus = rex.getBlockProgramStatus.bind(rex);
    rex.getBlockProgramStatus = (blockId: string) => {
      if (blockId === "block:fast") {
        fastStatusReads++;
        if (fastStatusReads <= 2) {
          return [
            {
              id: "r",
              state: "blocked",
              blocked_kind: "auth",
              blocked_message: "Sign in required",
              app: "fast-cli",
              updated_at: "2026-12-18T09:59:59Z",
              owner: { pid: process.pid },
            },
          ];
        }
      }
      return origGetStatus(blockId);
    };
    rex.statuses.set("block:fast", [
      { id: "r", state: "idle", app: "fast-cli", updated_at: "2026-12-18T10:00:00Z", owner: { pid: process.pid } },
    ]);
    rex.screens.set("block:fast", "ready>");

    rex.processes.set("block:blocked", {
      foreground: { pid: process.pid, name: "trust-cli", argv0: "trust-cli", cwd: canonicalRepo },
      ancestors: [],
    });
    rex.statuses.set("block:blocked", [
      { id: "r", state: "idle", app: "trust-cli", updated_at: "2026-12-18T10:00:00Z", owner: { pid: process.pid } },
    ]);
    rex.screens.set("block:blocked", "Do you trust the contents of this project?\n> Yes, I trust this folder");

    rex.processes.set("block:oscerr", {
      foreground: { pid: process.pid, name: "oscerr-cli", argv0: "oscerr-cli", cwd: canonicalRepo },
      ancestors: [],
    });
    rex.statuses.set("block:oscerr", [
      { id: "r", state: "idle", app: "oscerr-cli", updated_at: "2026-12-18T10:00:00Z", owner: { pid: process.pid } },
    ]);
    rex.screens.set("block:oscerr", "ready>");

    let fastCompletedAt = 0;
    rex.onSubmit = (blockId, text) => {
      const m = text.match(/request_id=([a-f0-9]+)/i);
      const reqId = m?.[1];
      if (!reqId) return;
      if (blockId === "block:fast") {
        const replyDir = join(stateDir, "replies");
        mkdirSync(replyDir, { recursive: true });
        writeFileSync(
          join(replyDir, `${reqId}.md`),
          `Fast peer reply!\n${buildReplySentinel(reqId)}\n`,
          "utf8",
        );
        fastCompletedAt = Date.now();
      } else if (blockId === "block:oscerr") {
        // Immediate error without any intermediate "working" poll tick, with empty OSC message and a secret on screen.
        rex.statuses.set("block:oscerr", [
          {
            id: "r",
            state: "error",
            app: "oscerr-cli",
            updated_at: "2026-12-18T10:00:02Z",
            owner: { pid: process.pid },
          },
        ]);
        rex.screens.set("block:oscerr", `You have hit your usage limit (token=${synthSecret})`);
      }
    };

    const makeMockAdapter = (id: string, classify: (s: string) => { state: "ready" | "dialog_blocked"; hasUnsentDraft: boolean; reason?: string }): HarnessAdapter => ({
      id,
      displayName: id,
      aliases: [],
      testedVersions: "1.0.0",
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
      detectProcess: (snap) =>
        snap.process.foreground?.name === id
          ? { adapterId: id, harnessPid: snap.process.foreground.pid, isForegroundItself: true }
          : null,
      resolveBinary: () => ({ executable: `/usr/local/bin/${id}`, prefixArgs: [], source: "path" }),
      resolveTranscript: () => ({ adapterId: id, status: "unavailable", confidence: "none", evidence: "none" }),
      readTranscript: () => ({ cursor: {}, turns: [], isIdle: true, hasPendingSubagents: false }),
      classifyScreen: classify,
      buildInteractiveLaunch: () => ({
        command: [`/usr/local/bin/${id}`],
        readOnlyEnforced: true,
        subagentPolicyEnforced: false,
      }),
    });

    const reg = new AdapterRegistry([
      makeMockAdapter("fast-cli", () => ({ state: "ready", hasUnsentDraft: false })),
      makeMockAdapter("trust-cli", (s) =>
        /Do you trust/i.test(s)
          ? { state: "dialog_blocked", hasUnsentDraft: false, reason: "workspace_trust_dialog" }
          : { state: "ready", hasUnsentDraft: false },
      ),
      makeMockAdapter("oscerr-cli", () => ({ state: "ready", hasUnsentDraft: false })),
    ]);

    const progressLines: string[] = [];
    const tStart = Date.now();
    const res = await fanoutPeers(rex, reg, {
      harnesses: ["fast-cli", "trust-cli", "oscerr-cli"],
      mode: "pane",
      cwd: canonicalRepo,
      prompt: "Quick critique",
      permissionProfile: "read-only",
      timeoutMs: 15_000,
      onProgress: (msg) => progressLines.push(msg),
      env,
    });
    const elapsed = Date.now() - tStart;

    assert.deepEqual(openOrder, ["block:fast", "block:blocked", "block:oscerr"], "all panes open up front in order");
    assert.ok(elapsed < 8_000, `fanout must fail fast without waiting for 15s timeout (took ${elapsed}ms)`);
    assert.ok(fastCompletedAt > 0);

    const fastOut = res.results.find((r) => r.harness === "fast-cli");
    const blockedOut = res.results.find((r) => r.harness === "trust-cli");
    const oscErrOut = res.results.find((r) => r.harness === "oscerr-cli");

    assert.equal(fastOut?.ok, true);
    assert.equal(fastOut?.replyMarkdown, "Fast peer reply!");
    assert.equal(blockedOut?.ok, false);
    assert.equal(blockedOut?.status, "spawn_failed");
    assert.equal(blockedOut?.blockId, "block:blocked");
    assert.match(blockedOut?.error ?? "", /workspace_trust_dialog/);
    assert.ok(res.keptPanes.includes("block:blocked"), "dialog-blocked pane must be tracked in keptPanes");

    assert.equal(oscErrOut?.ok, false);
    assert.equal(oscErrOut?.status, "failed");
    assert.match(oscErrOut?.error ?? "", /usage limit/i);
    assert.equal(oscErrOut?.error?.includes(synthSecret), false, "screen error tail must be redacted");
    assert.ok(res.keptPanes.includes("block:oscerr"));
    assert.ok(res.closedPanes.includes("block:fast"));
    assert.ok(progressLines.some((l) => l.includes("fast-cli completed")));
    assert.ok(progressLines.some((l) => l.includes("trust-cli spawn_failed")));
    assert.ok(progressLines.some((l) => l.includes("oscerr-cli failed")));
    assert.match(res.advisory ?? "", /--headless/, "read-only startup dialog failure should advise --headless");
  } finally {
    process.chdir(prevCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("PEER-2 only live leased aliases can cross sibling worktrees", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "peer-trees-"));
  const prev = process.cwd();
  t.after(() => { process.chdir(prev); rmSync(tmp, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, stdio: "pipe" });
  git("init", "root");
  git("-C", "root", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
  git("-C", "root", "worktree", "add", "--detach", "../sibling");
  git("init", "unrelated");
  process.chdir(join(tmp, "root"));
  const env = { ...process.env, REX_AGENTS_STATE_DIR: join(tmp, "state"), REX_BLOCK: "block:caller" };
  const rex = new FakeRexClient();
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const blockId = "block:worker";
  const cwd = join(tmp, "sibling");
  rex.blocks = [{ block_id: blockId, window_id: "window:other", creator_name: "com.superlogical.terminal" }];
  rex.processes.set(blockId, { foreground: { pid: process.pid, name: "claude", cwd } });
  rex.statuses.set(blockId, [{ state: "idle", app: "claude-code", owner: { pid: process.pid } }]);
  rex.screens.set(blockId, "❯ ");
  const identity = { hostId: rex.who.host_id, serverInstanceId: rex.who.instance_id, harness: "claude" };
  const { setPaneAlias } = await import("../src/rex/state.js");
  await setPaneAlias({ ...identity, blockId, alias: "worker" }, env);
  let sends = 0;
  rex.onSubmit = () => { sends++; };
  const ask = (target = "@worker", cwdFilter?: string) => askPeer(rex, registry, {
    target, cwdFilter, prompt: "check", env, noWait: true, waitIdleMs: 50,
  });
  const deny = async (target?: string, filter?: string) => {
    const out = await ask(target, filter).catch(() => null);
    assert.ok(!out || out.status === "failed");
  };
  await deny();
  const lease = await createPreSpawnLease({ ...identity, sessionId: "session:1", cwd, ephemeral: false }, env);
  await updateLease(lease.leaseId, { blockId, spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid), status: "active" }, env);
  await deny(blockId);
  await deny("@worker", process.cwd());
  assert.equal((await ask()).status, "delivered");
  assert.equal((await ask("worker", cwd)).status, "delivered");
  await updateLease(lease.leaseId, { spawnedStartSig: "recycled" }, env);
  await deny();
  await updateLease(lease.leaseId, { spawnedStartSig: getProcessStartSignature(process.pid), hostId: "other" }, env);
  await deny();
  await updateLease(lease.leaseId, { hostId: identity.hostId, cwd: join(tmp, "unrelated") }, env);
  rex.processes.set(blockId, { foreground: { pid: process.pid, name: "claude", cwd: join(tmp, "unrelated") } });
  await deny();
  assert.equal(sends, 2);
});

test("PEER-5 fanout emits its write advisory before the first launch", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "advisory-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const rex = new FakeRexClient();
  const messages: string[] = [];
  rex.openWindow = () => { messages.push("opening"); throw Error("fixture stops before launch"); };
  const res = await fanoutPeers(rex, new AdapterRegistry(undefined, { loadUserDeclarative: false }), {
    harnesses: ["claude", "claude"], prompt: "test", permissionProfile: "default",
    env: { ...process.env, REX_AGENTS_STATE_DIR: tmp, CLAUDE_CLI_PATH: process.execPath },
    onProgress: (m) => messages.push(m),
  });
  assert.match(messages[0]!, /permission prompt/i);
  assert.equal(messages[0], res.advisory);
  assert.equal(messages[1], "opening");
});

test("PEER-5 late Pi shutdown keeps the replacement registration active", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-reload-"));
  const old = process.env;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const load = () => {
    const events = new Map<string, (data: unknown, ctx: { mode: string; sessionManager: { getSessionId: () => string } }) => unknown>();
    rexAgentsPiExtension({ on: (key, fn) => { events.set(key, fn); } });
    return (key: string, id: string) => events.get(key)!({}, { mode: "tui", sessionManager: { getSessionId: () => id } });
  };
  try {
    process.env = { ...old, REX_BLOCK: "block:reload", REX_AGENTS_STATE_DIR: tmp };
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const previous = load();
    const next = load();
    next("session_start", "new");
    previous("session_shutdown", "old");
    next("agent_end", "updated");
    previous("agent_end", "old");
    assert.equal(readPaneRegistration("block:reload")?.sessionId, "updated");
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    process.env = old;
    rmSync(tmp, { recursive: true, force: true });
  }
});
