import "./support/own-home.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDeclarativeAdapter } from "../src/adapters/declarative.js";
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
import { createPreSpawnLease, getProcessStartSignature, readPaneRegistration, updateLease, writeAccountBinding } from "../src/rex/state.js";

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
    // A pane that was started on an account has a record of that. It goes with the pane: a pane's name is
    // never used twice, and a record nobody removes would lie in the state folder for two months.
    const { readAccountBinding: bindingOf, writeAccountBinding: bind } = await import("../src/rex/state.js");
    bind({ blockId: "block:claude-2", harness: "claude", account: "personal", folder: "/somewhere", usual: false, identity: "org-personal", unchecked: false }, env);
    bind({ blockId: "block:stays-open", harness: "claude", account: "personal", folder: "/somewhere", usual: false, identity: "org-personal", unchecked: false }, env);
    const leasedClose = await closeLeasedPanes(fake, { blockIds: ["block:claude-2"], env });
    assert.deepEqual(leasedClose.closedBlocks, ["block:claude-2"]);
    assert.equal(bindingOf("block:claude-2", env).state, "none");
    assert.equal(bindingOf("block:stays-open", env).state, "found", "a pane that was not closed keeps its record");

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

test("PEER-8 a zero exit before stdin finishes cannot turn a partial prompt into success", async () => {
  const worker = (id: string, script: string) => createDeclarativeAdapter({
    schemaVersion: 1, id, displayName: id, binaryNames: [process.execPath], interactiveTui: false,
    headless: { args: ["-e", script.replaceAll("\n", " ")], promptMode: "stdin", outputFormat: "text" },
  });
  const registry = new AdapterRegistry([
    // Keep the read end open beyond the worker exit. The child can close before
    // the parent receives EPIPE, even though the queued write never finished.
    worker("early", `
      require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 250)"], {
        stdio: ["inherit", "ignore", "ignore"],
      }).unref();
      console.log("usage");
    `),
    worker("reader", `
      let bytes = 0;
      process.stdin.on("data", chunk => bytes += chunk.length);
      process.stdin.on("end", () => console.log(bytes));
    `),
  ]);
  const prompt = "A".repeat(2_000_000);
  const { results } = await fanoutPeers(null as unknown as RexClient, registry, {
    harnesses: ["early", "reader"], mode: "headless", cwd: process.cwd(), prompt, permissionProfile: "default",
  });
  const reader = results.find(r => r.harness === "reader");
  assert.equal(reader?.ok, true, reader?.error);
  assert.equal(reader?.replyMarkdown, String(prompt.length));
  const early = results.find(r => r.harness === "early");
  assert.equal(early?.ok, false, "unfinished stdin must override exit zero");
  assert.match(early?.error ?? "", /stdin delivery failed/i);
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
  assert.equal((await ask("@@@WoRkEr", cwd)).status, "delivered");
  await updateLease(lease.leaseId, { spawnedStartSig: "recycled" }, env);
  await deny();
  await updateLease(lease.leaseId, { spawnedStartSig: getProcessStartSignature(process.pid), hostId: "other" }, env);
  await deny();
  await updateLease(lease.leaseId, { hostId: identity.hostId, cwd: join(tmp, "unrelated") }, env);
  rex.processes.set(blockId, { foreground: { pid: process.pid, name: "claude", cwd: join(tmp, "unrelated") } });
  await deny();
  await deny("@@worker");
  assert.equal(sends, 3);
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

const editors: Record<string, string> = {
  claude: "❯ ", agy: "> ", codex: "› Ask Codex to do anything\n\n  o3 default · ~",
  pi: "────────────\n\n────────────\nfooter", opencode: "opencode >", aider: "ask> ",
};

function mockConversation(t: import("node:test").TestContext) {
  const fake = new FakeRexClient();
  const dir = mkdtempSync(join(tmpdir(), "rex-roundtrip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  // Keep synthetic panes out of the developer's real transcript directories.
  const isolated = new AdapterRegistry(registry.list().map(a => ({
    ...a,
    resolveTranscript: () => ({ adapterId: a.id, confidence: "none" as const,
      status: "unavailable" as const, evidence: "test" }),
  })));
  const add = (name: string, block: string, cwd: string | undefined) => {
    fake.blocks.push({ block_id: block, creator_name: "com.superlogical.terminal" });
    fake.processes.set(block, { foreground: { name, cwd, pid: process.pid } });
    fake.screens.set(block, editors[name]!);
    fake.statuses.set(block, name === "aider" ? [] : [{ state: "idle", app: name, owner: { pid: process.pid } }]);
  };
  const env = (block: string) => ({ REX_BLOCK: block, REX_AGENTS_STATE_DIR: dir });
  return { fake, registry: isolated, add, env };
}

test("Each built-in caller addresses each existing harness, including a second instance of itself", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { readRequestRecord } = await import("../src/rex/state.js");
  const { extractFramedReply, waitForPeerRequest } = await import("../src/core/ask.js");
  const turns: { requestId: string; caller: string; target: string; answer: string }[] = [];
  for (const { id } of registry.list()) {
    add(id, "block:from-" + id, process.cwd());
    add(id, "block:to-" + id, process.cwd());
  }
  let delivered = 0;
  for (const { id: from } of registry.list()) {
    for (const { id: to } of registry.list()) {
      const caller = "block:from-" + from;
      const target = "block:to-" + to;
      const opts = { target, env: env(caller), prompt: "ping", noWait: true, waitIdleMs: 1000 };
      fake.onSubmit = (block, text) => {
        assert.equal(block, target);
        assert.ok(text.includes("caller: " + from + " (" + caller + ")"));
        assert.match(text, /Do NOT call/);
        assert.equal(extractFramedReply(text, text.match(/request_id=(\w+)/)![1]!), null);
        delivered++;
      };
      const res = await askPeer(fake, registry, opts);
      assert.equal(res.status, "delivered", from + " -> " + to + " " + res.error);
      const saved = readRequestRecord(res.requestId, opts.env)!;
      assert.equal(saved.callerHarness, from);
      assert.equal(saved.targetHarness, to);
      assert.equal(saved.relay, undefined);
      assert.equal(saved.screenReply, true);
      turns.push({ requestId: res.requestId, caller, target, answer: to + " answered " + from });
    }
  }
  assert.equal(delivered, registry.list().length ** 2);
  // Make all six replies visible in each pane. Resume out of order to prove
  // a waiter cannot pick the most recent answer or a different caller's turn.
  for (const { id } of registry.list()) {
    const target = "block:to-" + id;
    const history = turns.filter(t => t.target === target).map(t =>
      `BEGIN-${t.requestId}\n${t.answer}\nEND-${t.requestId}\n`).join("");
    fake.screens.set(target, history + editors[id]);
  }
  await Promise.all(turns.reverse().map(async turn => {
    const result = await waitForPeerRequest(fake, registry, turn.requestId, { env: env(turn.caller), waitMs: 5000 });
    assert.equal(result.status, "completed", turn.answer);
    assert.equal(result.fidelity, "screen_advisory");
    assert.equal(result.replyMarkdown, turn.answer);
    assert.equal(result.targetBlockId, turn.target);
  }));
});

test("Parent consultation binds recipient process, scope, depth and request lineage", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { readRequestRecord } = await import("../src/rex/state.js");
  const { waitForPeerRequest } = await import("../src/core/ask.js");
  add("claude", "block:a", process.cwd());
  add("codex", "block:b", process.cwd());
  add("aider", "block:c", process.cwd());
  const base = { target: "block:b", prompt: "ask C", env: env("block:a"), noWait: true };
  await assert.rejects(askPeer(fake, registry, { ...base, maxDepth: NaN }), /positive integer/);
  await assert.rejects(askPeer(fake, registry, { ...base, env: { ...base.env, REX_AGENTS_DEPTH: "1" }, maxDepth: 2 }), /increase/);
  let envelope = "";
  fake.onSubmit = (_, text) => { envelope = text; };
  const first = await askPeer(fake, registry, { ...base, maxDepth: 2 });
  assert.ok(envelope.includes("--parent " + first.requestId));
  const child = { ...base, target: "block:c", parentRequestId: first.requestId, env: env("block:b") };
  await assert.rejects(askPeer(fake, registry, { ...child, env: base.env }), /recipient pane/);
  await assert.rejects(askPeer(fake, registry, { ...child, target: "block:a" }), /cyclic/);
  for (const changes of [{ maxDepth: 9 }, { allowCrossRepo: true }, { readOnly: false }]) {
    await assert.rejects(askPeer(fake, registry, { ...child, ...changes }), /scoped and read-only/);
  }
  const proc = fake.processes.get("block:b")!;
  fake.processes.set("block:b", {});
  await assert.rejects(askPeer(fake, registry, child), /original recipient/);
  fake.processes.set("block:b", proc);
  const second = await askPeer(fake, registry, child);
  assert.equal(second.status, "delivered");
  assert.match(envelope, /depth=2\/2.*Do NOT call/);
  const record = readRequestRecord(second.requestId, child.env)!;
  assert.equal(record.parentRequestId, first.requestId);
  assert.equal(record.relay, undefined);
  await assert.rejects(askPeer(fake, registry, { ...child, parentRequestId: second.requestId }), /remaining depth/);
  fake.screens.set(child.target, 'BEGIN-' + second.requestId + '\nPONG\nEND-' + second.requestId + '\nask> ');
  const result = await waitForPeerRequest(fake, registry, second.requestId, { env: child.env, waitMs: 3000 });
  assert.equal(result.replyMarkdown, "PONG");
  assert.equal(result.fidelity, "screen_advisory");
});

test("A hidden folder is reached by the pane's own ID while its lease holds, and by a typed lease that matches", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const target = "block:hidden";
  add("codex", target, undefined);
  const opts = { env: env("block:caller"), target, prompt: "hello", noWait: true };
  const { leaseId } = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id,
    sessionId: "session:1", harness: "codex", cwd: process.cwd(), ephemeral: true }, opts.env);
  await updateLease(leaseId, { status: "active", blockId: target, spawnedPid: process.pid,
    spawnedStartSig: getProcessStartSignature(process.pid) }, opts.env);
  const asked: string[] = [];
  fake.onSubmit = (_block, text) => void asked.push(text);
  // Its ID is enough: the lease says which folder it was opened in. A wrong lease, typed, is still wrong.
  assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  await assert.rejects(askPeer(fake, registry, { ...opts, leaseId: "wrong" }), /doesn't show the folder/);
  await assert.rejects(askPeer(fake, registry, { ...opts, leaseId, allowCrossRepo: true }), /exact block/);
  // Its kind is not its name: that could be any pane of that kind.
  await assert.rejects(askPeer(fake, registry, { ...opts, target: "codex" }), /doesn't show the folder.*by that ID or by its name/);
  const pinned = { ...opts, leaseId };
  assert.equal((await askPeer(fake, registry, pinned)).status, "delivered");
  assert.equal(asked.length, 2);
  fake.screens.set(target, "unrecognized editor");
  assert.equal((await askPeer(fake, registry, pinned)).status, "failed");
  assert.equal((await askPeer(fake, registry, opts)).status, "failed");
  await updateLease(leaseId, { spawnedStartSig: "stale" }, opts.env);
  await assert.rejects(askPeer(fake, registry, pinned), /doesn't show the folder/);
  await assert.rejects(askPeer(fake, registry, opts), /doesn't show the folder/);
  assert.equal(asked.length, 2);
});

test("HIDDEN-10 a quick answer from Codex is read from its conversation, not off the screen, and the pane can be read after it", async t => {
  const fake = new FakeRexClient();
  const dir = mkdtempSync(join(tmpdir(), "rex-quick-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Codex as it is, looking for its conversations in a home of this test's own.
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const e = { REX_BLOCK: "block:caller", REX_AGENTS_STATE_DIR: join(dir, "state"), HOME: dir };
  const target = "block:quick";
  fake.blocks.push({ block_id: target, creator_name: "com.superlogical.terminal" });
  fake.processes.set(target, { foreground: { name: "codex", cwd: undefined, pid: process.pid } });
  fake.screens.set(target, editors.codex!);
  fake.statuses.set(target, [{ state: "idle", app: "codex", owner: { pid: process.pid } }]);
  const lease = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id,
    sessionId: "session:1", harness: "codex", cwd: process.cwd(), ephemeral: false }, e);
  await updateLease(lease.leaseId, { status: "active", blockId: target, spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) }, e);

  const day = join(dir, ".codex", "sessions", "2026", "12", "26");
  mkdirSync(day, { recursive: true });
  const talk = join(day, "rollout-2026-12-26T10-00-00-01a00000-0000-7000-8000-00000000000a.jsonl");
  fake.onSubmit = (_block, text) => {
    const id = text.match(/request_id=(\w+)/)![1]!;
    fake.screens.set(target, `${text}\n\n${editors.codex}`);
    // Half a second on, after the first look for the conversation and within a second of it: the conversation
    // is written, and the answer is on the screen in the same moment.
    setTimeout(() => {
      writeFileSync(talk, [
        { type: "session_meta", payload: { id: "01a00000-0000-7000-8000-00000000000a", cwd: process.cwd(), parent_thread_id: null } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
        { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "from the conversation" }] } },
        { type: "event_msg", payload: { type: "task_complete" } },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      fake.screens.set(target, `${text}\n\nBEGIN-${id}\nfrom the screen\nEND-${id}\n\n${editors.codex}`);
    }, 500);
  };
  const done = await askPeer(fake, registry, { target, prompt: "hello", waitReplyMs: 8_000, env: e });
  assert.deepEqual([done.status, done.fidelity, done.replyMarkdown], ["completed", "structured_transcript", "from the conversation"]);
  // The pane is known now: reading it needs no screen.
  const read = peekPeer(fake, registry, { target, env: e });
  assert.deepEqual([read.fidelity, read.transcriptConfidence, read.turns.at(-1)?.text], ["structured_transcript", "exact", "from the conversation"]);
  // Known by the harness's own process, also when the answer came while a tool of its ran in front, and
  // written down once, not at every look.
  assert.equal(readPaneRegistration(target, process.pid, e)?.pid, process.pid);
  const { readRequestRecord } = await import("../src/rex/state.js");
  assert.equal(readRequestRecord(done.requestId, e)?.transcriptConfidence, "exact");
});

test("HIDDEN-11 a wait picked up later reads Codex's conversation from the folder of the account its pane was started on", async t => {
  const { getAccountsPath } = await import("../src/core/accounts.js");
  const { waitForPeerRequest } = await import("../src/core/ask.js");
  const fake = new FakeRexClient();
  const dir = mkdtempSync(join(tmpdir(), "rex-later-"));
  // Stands in for Codex where Linux hides what a program was started with: started with nothing, so its
  // own surroundings name no folder, and only the pane's lease says which account it is on.
  const codex = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: {}, stdio: "ignore" });
  t.after(() => {
    codex.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const pid = codex.pid!;
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  // Once with the pane's lease still running, and once after it has run out, when the record of what the pane
  // was started with is what is left.
  for (const by of ["lease", "record"]) {
    const e = { REX_BLOCK: "block:caller", REX_AGENTS_STATE_DIR: join(dir, by, "state"), HOME: join(dir, by),
      XDG_CONFIG_HOME: join(dir, by, ".config"), XDG_DATA_HOME: join(dir, by, ".data") };
    const folder = join(dir, by, "personal");
    mkdirSync(join(dir, by, ".config", "rex-agents"), { recursive: true });
    writeFileSync(getAccountsPath(e), JSON.stringify({ version: 1, accounts: { personal: { label: "Home" } },
      profiles: { codex: { personal: { home: folder, identity: null } } } }));
    const target = "block:later-" + by;
    fake.blocks.push({ block_id: target, creator_name: "com.superlogical.terminal" });
    fake.processes.set(target, { foreground: { name: "codex", cwd: undefined, pid } });
    fake.screens.set(target, editors.codex!);
    fake.statuses.set(target, [{ state: "idle", app: "codex", owner: { pid } }]);
    const lease = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id,
      sessionId: "session:1", harness: "codex", cwd: process.cwd(), ephemeral: false, account: "personal" }, e);
    await updateLease(lease.leaseId, { status: "active", blockId: target, spawnedPid: pid, spawnedStartSig: getProcessStartSignature(pid) }, e);

    let asked = "";
    fake.onSubmit = (_block, text) => {
      asked = text;
      fake.screens.set(target, `${text}\n\n${editors.codex}`);
    };
    const sent = await askPeer(fake, registry, { target, prompt: "hello", noWait: true, env: e });
    assert.equal(sent.status, "delivered");
    // The answer comes after `ask` has gone: into the account's folder, and onto the screen.
    const id = asked.match(/request_id=(\w+)/)![1]!;
    const day = join(folder, "sessions", "2026", "12", "26");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-2026-12-26T10-00-00-01a00000-0000-7000-8000-00000000000b.jsonl"), [
      { type: "session_meta", payload: { id: "01a00000-0000-7000-8000-00000000000b", cwd: process.cwd(), parent_thread_id: null } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: asked }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "from the account's conversation" }] } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    fake.screens.set(target, `${asked}\n\nBEGIN-${id}\nfrom the screen\nEND-${id}\n\n${editors.codex}`);
    if (by === "record") {
      await updateLease(lease.leaseId, { status: "released" }, e);
      writeAccountBinding({ blockId: target, harness: "codex", account: "personal", folder, usual: false, identity: null, unchecked: true, pid }, e);
    }

    const done = await waitForPeerRequest(fake, registry, sent.requestId, { waitMs: 8_000, env: e });
    assert.deepEqual([done.status, done.fidelity, done.replyMarkdown], ["completed", "structured_transcript", "from the account's conversation"], by);
  }
});

test("HIDDEN-9 a pane opened here is asked and read by its name where its folder is hidden, and only then", async t => {
  const { setPaneAlias } = await import("../src/rex/state.js");
  const { fake, registry, add, env } = mockConversation(t);
  const e = env("block:caller");
  const target = "block:mine";
  add("codex", target, undefined);
  const asked: string[] = [];
  fake.onSubmit = (_block, text) => void asked.push(text);
  const lease = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id,
    sessionId: "session:1", harness: "codex", cwd: process.cwd(), ephemeral: false }, e);
  const hold = { status: "active" as const, blockId: target, spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) };
  await updateLease(lease.leaseId, hold, e);
  await setPaneAlias({ alias: "reviewer", blockId: target, serverInstanceId: fake.who.instance_id, hostId: fake.who.host_id, harness: "codex" }, e);
  const ask = (more = {}) => askPeer(fake, registry, { target: "@reviewer", prompt: "hello", noWait: true, env: e, ...more });

  assert.equal((await ask()).status, "delivered", "by its name");
  assert.equal((await ask({ target })).status, "delivered", "by its ID");
  assert.equal(asked.length, 2);
  // Reading it gets as far as the conversation: the folder no longer stands in the way.
  const read = peekPeer(fake, registry, { target: "@reviewer", allowScreenFallback: true, env: e });
  assert.deepEqual([read.blockId, read.cwd, read.fidelity], [target, process.cwd(), "screen_advisory"]);
  assert.throws(() => peekPeer(fake, registry, { target: "@reviewer", env: e }), /Structured transcript is unavailable/);

  // What the lease says about the folder is what scope is measured with.
  const found = (opts = {}) => discoverAgents(fake, registry, { env: e, namedBlock: "@reviewer", ownNamedLease: true, ...opts });
  assert.deepEqual(found().agents.map((a) => [a.blockId, a.cwd, a.ownLeasePin]), [[target, process.cwd(), lease.leaseId]]);
  assert.deepEqual(found({ ownNamedLease: false }).agents, [], "only who asks for it by name");
  assert.deepEqual(found({ namedBlock: undefined }).agents, [], "a list names nothing");
  await updateLease(lease.leaseId, { cwd: tmpdir() }, e);
  await assert.rejects(ask(), /@reviewer|doesn't show the folder|scope/, "opened for another folder");
  assert.throws(() => peekPeer(fake, registry, { target, allowScreenFallback: true, env: e }));
  await updateLease(lease.leaseId, { cwd: process.cwd() }, e);

  // Another program in the pane, or a pane that is no longer leased, ends it.
  await updateLease(lease.leaseId, { spawnedStartSig: "stale" }, e);
  await assert.rejects(ask({ target }), /doesn't show the folder/);
  await updateLease(lease.leaseId, hold, e);
  assert.equal((await ask({ target })).status, "delivered");
  await updateLease(lease.leaseId, { status: "released" }, e);
  await assert.rejects(ask({ target }), /doesn't show the folder/);
  await updateLease(lease.leaseId, hold, e);

  // A folder that can be seen is believed before the lease, as it always was.
  fake.processes.get(target)!.foreground!.cwd = process.cwd();
  assert.equal(found().agents[0]?.ownLeasePin, undefined);
  fake.processes.get(target)!.foreground!.cwd = tmpdir();
  await assert.rejects(ask({ target }));
  fake.processes.get(target)!.foreground!.cwd = undefined;

  // Another machine keeps its own rule.
  const far = mockConversation(t);
  Object.assign(far.fake, { server: "box", who: { ...far.fake.who, block_id: undefined } });
  const fe = far.env("block:caller");
  far.add("codex", target, undefined);
  const theirs = await createPreSpawnLease({ hostId: far.fake.who.host_id, serverInstanceId: far.fake.who.instance_id,
    sessionId: "session:1", harness: "codex", cwd: "/srv/project", ephemeral: false }, fe);
  await updateLease(theirs.leaseId, hold, fe);
  await assert.rejects(askPeer(far.fake, far.registry, { target, prompt: "hello", noWait: true, env: fe }), /doesn't show the folder.*--lease-id/);
  // Reading takes no lease: the advice is one that works for reading, and it does.
  assert.throws(() => peekPeer(far.fake, far.registry, { target, env: fe }),
    (err: Error) => /doesn't show the folder.*to read it, use rex-agents peek block:mine --host box --allow-cross-repo without --cwd\.$/.test(err.message) && !err.message.includes("--lease-id"));
  assert.equal(peekPeer(far.fake, far.registry, { target, allowCrossRepo: true, env: fe }).blockId, target);
  assert.equal(asked.length, 3);
});

test("HIDDEN-1 a new agent whose directory the system hides still gets its first question, here and on another machine", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  for (const server of [undefined, "box"]) {
    const { fake, registry, add, env } = mockConversation(t);
    // A client for another machine is in no pane of that machine.
    if (server) Object.assign(fake, { server, who: { ...fake.who, block_id: undefined } });
    const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
    const e = { ...env("block:caller"), REX_AGENTS_REMOTE_BIN_CODEX: "/opt/bin/codex" };
    add("codex", "block:new1", undefined);
    const asked: string[] = [];
    fake.onSubmit = (_block, text) => void asked.push(text);
    const launch = { harness: "codex", initialPrompt: "hello", noWait: true, env: e, ...(server ? { cwd: "/srv/project" } : {}) };
    const { lease, initialAskOutcome } = await spawnPeerInRex(fake, binary, launch);
    assert.equal(initialAskOutcome?.status, "delivered", server ?? "this machine");
    assert.equal(asked.length, 1);

    // Nobody else's word is taken for that directory, and the refusal says what to do. On this machine the
    // pane's own ID says which lease is meant; on another one the lease is typed.
    const again = { target: "block:new1", prompt: "again", noWait: true, env: e, ...(server ? { cwdFilter: "/srv/project" } : {}) };
    if (server) await assert.rejects(askPeer(fake, binary, again), new RegExp("doesn't show the folder.*--lease-id " + lease.leaseId));
    else {
      assert.equal((await askPeer(fake, binary, again)).status, "delivered");
      assert.equal(asked.pop()?.includes("again"), true);
    }
    await assert.rejects(askPeer(fake, binary, { ...again, target: "codex" }), /doesn't show the folder/);
    assert.deepEqual(discoverAgents(fake, binary, { env: e }).hiddenDirectory, [{ blockId: "block:new1", harness: "codex", leaseId: lease.leaseId, ...(server ? {} : { byName: true }) }]);
    assert.equal(discoverAgents(fake, binary, { env: e, allowCrossRepo: true }).hiddenDirectory, undefined);

    // Exactly the pane this caller opened, by its lease.
    const { cwdFilter: _, ...exact } = { cwdFilter: "", ...again, leaseId: lease.leaseId };
    assert.equal((await askPeer(fake, binary, exact)).status, "delivered");
    await assert.rejects(askPeer(fake, binary, { ...exact, leaseId: "wrong" }), /doesn't show the folder/);
    await assert.rejects(askPeer(fake, binary, { ...exact, cwdFilter: "/srv/project" }), /exact block/);

    // Another program in that pane, a restarted server or another directory ends the claim.
    const own = { ...again, ownLaunchLeaseId: lease.leaseId };
    const proc = fake.processes.get("block:new1")!.foreground!;
    proc.pid = 1;
    fake.statuses.set("block:new1", [{ state: "idle", app: "codex", owner: { pid: 1 } }]);
    await assert.rejects(askPeer(fake, binary, own), /doesn't show the folder/);
    await assert.rejects(askPeer(fake, binary, exact), /doesn't show the folder/);
    proc.pid = process.pid;
    fake.statuses.set("block:new1", [{ state: "idle", app: "codex", owner: { pid: process.pid } }]);
    fake.who = { ...fake.who, instance_id: "inst-restarted" };
    await assert.rejects(askPeer(fake, binary, own));
    fake.who = { ...fake.who, instance_id: "inst-test-1" };
    proc.cwd = "/somewhere/else";
    await assert.rejects(askPeer(fake, binary, own));
    const moved = await askPeer(fake, binary, exact).then((r) => r.error, (err: Error) => err.message);
    assert.match(moved ?? "", server ? /no longer matches/ : /No peer agent/);
    assert.equal(asked.length, 2);
  }
});

test("HIDDEN-2 an answer from another machine is found when that harness hides HTML comments", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  Object.assign(fake, { server: "box", who: { ...fake.who, block_id: undefined } });
  const e = env("block:caller");
  for (const [harness, frame] of [["agy", true], ["claude", false]] as const) {
    const target = "block:" + harness;
    add(harness, target, "/srv/project");
    const editor = fake.screens.get(target)!;
    let answer = (id: string) => `  BEGIN-${id}\n  fine\n  END-${id}`;
    fake.onSubmit = (_block, text) => {
      const id = text.match(/request_id=(\w+)/)![1]!;
      assert.equal(text.includes("BEGIN-" + id), frame, harness);
      assert.equal(text.includes("REX_AGENTS_EOF"), !frame, harness);
      if (!frame) answer = () => `fine\n<!-- REX_AGENTS_EOF:${id} -->`;
      fake.screens.set(target, `${text}\n\n${answer(id)}\n\n${editor}`);
    };
    // The wait ends when the answer is seen. The limit is only for a machine too busy to look in three seconds.
    const done = await askPeer(fake, registry, { target, prompt: "hello", cwdFilter: "/srv/project", waitReplyMs: 15_000, env: e });
    assert.deepEqual([done.status, done.replyMarkdown], ["completed", "fine"], harness);
    // The question alone, with its own mention of the markers, is no answer.
    fake.screens.set(target, editor);
    fake.onSubmit = (_block, text) => void fake.screens.set(target, `${text}\n\n${editor}`);
    assert.equal((await askPeer(fake, registry, { target, prompt: "hello", cwdFilter: "/srv/project", waitReplyMs: 600, env: e })).status, "running", harness);
  }
});

test("HIDDEN-3 the first question waits until the editor is drawn", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  const { fake, registry, add, env } = mockConversation(t);
  const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
  add("codex", "block:new1", process.cwd());
  const editor = fake.screens.get("block:new1")!;
  fake.screens.set("block:new1", "  >_ OpenAI Codex");
  // It says nothing for a while, then reports idle, and only later draws.
  const idle = fake.statuses.get("block:new1")!;
  fake.statuses.set("block:new1", []);
  setTimeout(() => fake.statuses.set("block:new1", idle), 700);
  let looks = 0;
  const capture = fake.captureBlock.bind(fake);
  fake.captureBlock = (block) => { if (++looks === 5) fake.screens.set(block, editor); return capture(block); };
  const { initialAskOutcome } = await spawnPeerInRex(fake, binary, { harness: "codex", initialPrompt: "hello", noWait: true, env: env("block:caller") });
  assert.equal(initialAskOutcome?.status, "delivered", initialAskOutcome?.error);
});

test("HIDDEN-3b a harness that goes back to work before its editor is drawn is waited for again", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  const { fake, registry, add, env } = mockConversation(t);
  const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
  add("codex", "block:new1", process.cwd());
  const editor = fake.screens.get("block:new1")!;
  // Idle with half an editor, back to work, idle again, and only then the whole editor.
  fake.screens.set("block:new1", editor.split("\n")[0]!);
  const idle = fake.statuses.get("block:new1")!;
  const start = Date.now();
  setTimeout(() => fake.statuses.set("block:new1", [{ state: "working", app: "codex", owner: { pid: process.pid } }]), 1_200);
  setTimeout(() => fake.statuses.set("block:new1", idle), 3_600);
  setTimeout(() => fake.screens.set("block:new1", editor), 5_000);
  let sentAfter = 0;
  fake.onSubmit = () => void (sentAfter = Date.now() - start);
  const { initialAskOutcome } = await spawnPeerInRex(fake, binary, { harness: "codex", initialPrompt: "hello", noWait: true, env: env("block:caller") });
  // Three seconds of patience had passed since the first idle report when the second one came.
  assert.equal(initialAskOutcome?.status, "delivered", initialAskOutcome?.error);
  assert.ok(sentAfter >= 5_000, `sent after ${sentAfter} ms, before the editor was there`);
});

test("HIDDEN-4 a group's first question arrives too, and a launch that may not ask opens nothing", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  const { fanoutPeers } = await import("../src/core/fanout.js");
  const { fake, registry, add, env } = mockConversation(t);
  const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
  const e = env("block:caller");
  let opened = 0;
  const open = fake.openWindow.bind(fake);
  fake.openWindow = () => { opened++; return open(); };
  for (const limit of [{ REX_AGENTS_DEPTH: "1" }, { REX_AGENTS_DEPTH: "x" }]) {
    const nested = { ...e, ...limit };
    await assert.rejects(spawnPeerInRex(fake, binary, { harness: "codex", initialPrompt: "hello", env: nested }), /depth|DEPTH/);
    await assert.rejects(fanoutPeers(fake, binary, { harnesses: ["codex"], prompt: "hello", mode: "pane", env: nested }), /depth|DEPTH/);
  }
  assert.equal(opened, 0);
  add("codex", "block:new1", undefined);
  const editor = fake.screens.get("block:new1")!;
  fake.onSubmit = (block, text) => {
    const id = text.match(/request_id=(\w+)/)![1]!;
    fake.screens.set(block, `${text}\n\nBEGIN-${id}\nfine\nEND-${id}\n\n${editor}`);
  };
  const { results } = await fanoutPeers(fake, binary, { harnesses: ["codex"], prompt: "hello", mode: "pane", timeoutMs: 15_000, env: e });
  assert.deepEqual([opened, results[0]?.status, results[0]?.error, results[0]?.replyMarkdown], [1, "completed", undefined, "fine"]);
});

test("ASK-NEXT a new pane's next question is given as a command that works from where it was opened", async t => {
  const { askNextCommand, spawnPeerInRex } = await import("../src/core/spawn.js");
  const lease = { leaseId: "0123456789ab", cwd: process.cwd() };
  const pane = { blockId: "block:new1", lease };
  assert.equal(askNextCommand({ ...pane, alias: "reviewer" }, false), 'rex-agents ask @reviewer "your question"');
  assert.equal(askNextCommand(pane, false), 'rex-agents ask block:new1 "your question"');
  // Opened for another repository, it is out of scope for a plain question from here.
  assert.equal(askNextCommand({ ...pane, alias: "reviewer", lease: { ...lease, cwd: tmpdir() } }, false), 'rex-agents ask @reviewer --allow-cross-repo "your question"');
  assert.equal(askNextCommand({ ...pane, alias: "reviewer" }, false, tmpdir()), 'rex-agents ask @reviewer --allow-cross-repo "your question"');
  // This machine reached by its own name is this machine.
  assert.equal(askNextCommand({ ...pane, alias: "reviewer", server: "me" }, false), 'rex-agents ask @reviewer "your question"');
  // Another machine: the ID and the lease, and a name with a space is one word.
  assert.equal(askNextCommand({ ...pane, alias: "reviewer", server: "my box", lease: { ...lease, cwd: "/srv/project" } }, true),
    `rex-agents ask block:new1 --host 'my box' --lease-id 0123456789ab "your question"`);

  // And what it says is true: the command it gives reaches the pane, here and there.
  for (const server of [undefined, "box"]) {
    const { fake, registry, add, env } = mockConversation(t);
    if (server) Object.assign(fake, { server, who: { ...fake.who, block_id: undefined } });
    const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
    const e = { ...env("block:caller"), REX_AGENTS_REMOTE_BIN_CODEX: "/opt/bin/codex" };
    add("codex", "block:new1", undefined);
    const opened = await spawnPeerInRex(fake, binary, { harness: "codex", alias: "reviewer", env: e, ...(server ? { cwd: "/srv/project" } : {}) });
    const words = askNextCommand(opened, Boolean(server)).split(" ");
    assert.deepEqual(words.slice(0, 2), ["rex-agents", "ask"]);
    const flag = (name: string) => words.includes(name) ? words[words.indexOf(name) + 1] : undefined;
    assert.equal(flag("--host"), server);
    const asked = await askPeer(fake, binary, { target: words[2]!, prompt: "hello", noWait: true, env: e,
      ...(flag("--lease-id") ? { leaseId: flag("--lease-id") } : {}), allowCrossRepo: words.includes("--allow-cross-repo") });
    assert.equal(asked.status, "delivered", server ?? "this machine");
  }
});

test("HIDDEN-4b a question in a group that does not finish says how to close the pane it left open", async t => {
  const { fanoutPeers } = await import("../src/core/fanout.js");
  for (const server of [undefined, "my box"]) {
    const { fake, registry, add, env } = mockConversation(t);
    if (server) Object.assign(fake, { server, who: { ...fake.who, block_id: undefined } });
    const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
    const e = { ...env("block:caller"), REX_AGENTS_REMOTE_BIN_CODEX: "/opt/bin/codex" };
    add("codex", "block:new1", undefined);
    const where = server ? { cwd: "/srv/project" } : {};
    const close = `rex-agents close block:new1 --include-needs-human${server ? " --host 'my box'" : ""}`;
    // The question is taken and never answered.
    const late = await fanoutPeers(fake, binary, { harnesses: ["codex"], prompt: "hello", mode: "pane", timeoutMs: 600, env: e, ...where });
    assert.deepEqual([late.results[0]?.ok, late.keptPanes, late.results[0]?.closeCommand], [false, ["block:new1"], close], JSON.stringify(late.results[0]));
    if (server) continue;
    // The pane takes no question at all: the reason is followed by the command, once.
    fake.onSubmit = () => { throw new Error("The pane went away."); };
    const failed = await fanoutPeers(fake, binary, { harnesses: ["codex"], prompt: "hello", mode: "pane", timeoutMs: 600, env: e, ...where });
    const [one] = failed.results;
    assert.equal(one?.ok, false);
    assert.equal(one?.closeCommand, close);
    assert.equal(one?.error?.split("rex-agents close ").length, 2, one?.error);
    assert.ok(one?.error?.endsWith(`Its pane is still open. To close it, run ${close}.`), one?.error);
    // One that answered is closed, and has nothing to close.
    const editor = fake.screens.get("block:new1")!;
    fake.onSubmit = (block, text) => {
      const id = text.match(/request_id=(\w+)/)![1]!;
      fake.screens.set(block, `${text}\n\nBEGIN-${id}\nfine\nEND-${id}\n\n${editor}`);
    };
    const fine = await fanoutPeers(fake, binary, { harnesses: ["codex"], prompt: "hello", mode: "pane", timeoutMs: 15_000, env: e, ...where });
    assert.deepEqual([fine.results[0]?.ok, fine.results[0]?.closeCommand, fine.results[0]?.error], [true, undefined, undefined]);
  }
});

test("HIDDEN-5 a launch's first question goes to no other process, also when its folder can be seen", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  for (const change of ["none", "process", "server", "released"]) {
    const { fake, registry, add, env } = mockConversation(t);
    const binary = new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
    const e = env("block:caller");
    add("codex", "block:new1", process.cwd());
    let asked = 0;
    fake.onSubmit = () => void asked++;
    const { lease } = await spawnPeerInRex(fake, binary, { harness: "codex", env: e });
    const { process: _, ...own } = { process: 0, target: "block:new1", ownLaunchLeaseId: lease.leaseId, cwdFilter: process.cwd(), prompt: "hello", noWait: true, env: e };
    if (change === "process") {
      fake.processes.get("block:new1")!.foreground!.pid = 1;
      fake.statuses.set("block:new1", [{ state: "idle", app: "codex", owner: { pid: 1 } }]);
    }
    if (change === "released") await updateLease(lease.leaseId, { status: "released" }, e);
    if (change === "server") fake.who = { ...fake.who, instance_id: "inst-restarted" };
    const problem = await askPeer(fake, binary, own).then((r) => r.error, (err: Error) => err.message);
    if (change === "none") assert.equal(problem, undefined);
    else assert.match(problem ?? "", /no longer matches the pinned lease|does not match --lease-id/, change);
    assert.equal(asked, change === "none" ? 1 : 0, change);
  }
});

test("HIDDEN-8 a system without ps still delivers, and another folder than the one asked for never becomes the agreed one", async t => {
  const { spawnPeerInRex } = await import("../src/core/spawn.js");
  const codex = (registry: AdapterRegistry) => new AdapterRegistry(registry.list().map(a => ({ ...a, resolveBinary: () => ({ executable: "/opt/bin/codex", prefixArgs: [], source: "path" as const }) })));
  const here = mockConversation(t);
  here.add("codex", "block:new1", process.cwd());
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const { initialAskOutcome } = await spawnPeerInRex(here.fake, codex(here.registry), { harness: "codex", initialPrompt: "hello", noWait: true, env: here.env("block:caller") });
    assert.equal(initialAskOutcome?.status, "delivered", initialAskOutcome?.error);
  } finally {
    process.env.PATH = path;
  }

  for (const start of ["/etc", "/srv/project"]) {
    const far = mockConversation(t);
    Object.assign(far.fake, { server: "box", who: { ...far.fake.who, block_id: undefined } });
    const e = { ...far.env("block:caller"), REX_AGENTS_REMOTE_BIN_CODEX: "/opt/bin/codex" };
    far.add("codex", "block:new1", start);
    const { lease } = await spawnPeerInRex(far.fake, codex(far.registry), { harness: "codex", cwd: "/srv/project", env: e });
    assert.equal(lease.cwd, "/srv/project");
    const asked = await askPeer(far.fake, far.registry, { target: "block:new1", leaseId: lease.leaseId, prompt: "hello", noWait: true, env: e });
    assert.equal(asked.status, start === "/etc" ? "failed" : "delivered", asked.error);
    if (start === "/etc") await assert.rejects(spawnPeerInRex(far.fake, codex(far.registry), { harness: "codex", cwd: "/srv/project", initialPrompt: "hello", env: e }),
      /No peer agent.*still open.*rex-agents close block:new1 --include-needs-human --host box/);
  }
});

test("HIDDEN-6 the note about agents left out says no more than scope allows", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const e = env("block:caller");
  const hidden = (opts = {}) => discoverAgents(fake, registry, { env: e, ...opts }).hiddenDirectory;
  add("codex", "block:theirs", undefined);
  assert.deepEqual(hidden(), [{ harness: "codex" }], "no ID of a pane nobody here opened");
  assert.deepEqual(hidden({ namedBlock: "block:theirs" }), [{ harness: "codex", blockId: "block:theirs" }]);
  const lease = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id, sessionId: "session:1", harness: "codex", cwd: tmpdir(), ephemeral: true }, e);
  const hold = { status: "active" as const, blockId: "block:theirs", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) };
  await updateLease(lease.leaseId, hold, e);
  assert.equal(hidden(), undefined, "opened for another folder: not a word");
  await updateLease(lease.leaseId, { cwd: process.cwd() }, e);
  assert.deepEqual(hidden(), [{ harness: "codex", blockId: "block:theirs", leaseId: lease.leaseId, byName: true }]);
  await updateLease(lease.leaseId, { spawnedStartSig: "stale" }, e);
  assert.deepEqual(hidden(), [{ harness: "codex" }], "a lease that no longer holds gives no advice that fails");

  const far = mockConversation(t);
  Object.assign(far.fake, { server: "box", who: { ...far.fake.who, block_id: undefined } });
  far.add("codex", "block:1\u001b[31m\nRun: this", undefined);
  assert.equal(discoverAgents(far.fake, far.registry, { env: far.env("block:caller") }).hiddenDirectory, undefined, "without a folder everything there is out of scope");
  const named = discoverAgents(far.fake, far.registry, { env: far.env("block:caller"), cwdFilter: "/srv", namedBlock: "block:1\u001b[31m\nRun: this" }).hiddenDirectory;
  assert.ok(named?.[0]?.blockId && !/[\u001b\n]/.test(named[0].blockId), JSON.stringify(named));

  // An exact ID is explained even when another agent of that kind is in scope.
  add("codex", "block:visible", process.cwd());
  await assert.rejects(askPeer(fake, registry, { target: "block:theirs", prompt: "hello", noWait: true, env: e }), /block:theirs runs codex.*doesn't show the folder.*without --cwd/);
});

test("HOSTS-ID a made-up block ID on another machine, or somebody else's pane there, is called that and nothing wider is suggested", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  Object.assign(fake, { server: "box", who: { ...fake.who, block_id: undefined } });
  const e = env("block:caller");
  const ask = (target: string, more = {}) => askPeer(fake, registry, { target, prompt: "hello", noWait: true, env: e, ...more });
  const plain = (target: string) => new RegExp(`^Error: No such pane on "box", or not yours: ${target}\\.$`);
  // Nothing is there at all, then somebody else's agent is.
  await assert.rejects(ask("block:made-up"), plain("block:made-up"));
  add("codex", "block:theirs", "/srv/project");
  await assert.rejects(ask("block:made-up"), plain("block:made-up"));
  await assert.rejects(ask("block:theirs"), plain("block:theirs"));
  assert.throws(() => peekPeer(fake, registry, { target: "block:theirs", env: e }), plain("block:theirs"));
  await assert.rejects(ask("block:made-up", { cwdFilter: "/srv/project" }), plain("block:made-up"));
  await assert.rejects(ask("block:made-up", { allowCrossRepo: true }), plain("block:made-up"));
  await assert.rejects(ask("block:\u001b[31mred\nRun: this"), (err: Error) => !/[\u001b\n]/.test(err.message) && /^No such pane on "box", or not yours: /.test(err.message));
  // Somebody else's pane is still reached by who says so in so many words.
  assert.equal((await ask("block:theirs", { cwdFilter: "/srv/project" })).status, "delivered");
  assert.equal((await ask("block:theirs", { allowCrossRepo: true })).status, "delivered");

  // A pane that was opened from here and is somewhere else than asked keeps the advice that helps.
  const lease = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id, sessionId: "session:1", harness: "codex", cwd: "/srv/other", ephemeral: false }, e);
  await updateLease(lease.leaseId, { status: "active", blockId: "block:theirs", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) }, e);
  await assert.rejects(ask("block:theirs", { cwdFilter: "/srv/elsewhere" }), /No peer agent panes found on remote host "box".*--cwd/);
  // A name that is no block ID, and a made-up ID on this machine, are told what they were told before.
  await assert.rejects(ask("nobody"), /No peer agent/);
  const here = mockConversation(t);
  await assert.rejects(askPeer(here.fake, here.registry, { target: "block:made-up", prompt: "hello", noWait: true, env: here.env("block:caller") }), /No peer agent panes found in the current scope/);
});

test("HIDDEN-7 the instruction itself, wrapped in a narrow pane, is no answer", async () => {
  const { extractFramedReply } = await import("../src/core/ask.js");
  const id = "0".repeat(32);
  assert.equal(extractFramedReply(`put\nBEGIN-${id}\n  on a line by itself, then your answer,\n  then\nEND-${id}\non a line`, id), null);
  assert.equal(extractFramedReply(`BEGIN-${id}\n    on a line by itself, then your\n    answer, then\nEND-${id}`, id), null);
  assert.equal(extractFramedReply(`BEGIN-${id}\n  put it on a line by itself, then your answer\nEND-${id}`, id), "put it on a line by itself, then your answer");
});

test("ACCT-1 no prompt reaches a peer whose sign-in changed since it started, also after its lease ran out", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const home = mkdtempSync(join(tmpdir(), "rex-acct-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, "personal");
  mkdirSync(folder);
  const signIn = (who: string) => writeFileSync(join(folder, "auth.json"), JSON.stringify({ tokens: { account_id: who } }));
  signIn("acct-personal");
  const target = "block:acct";
  add("codex", target, process.cwd());
  let pastes = 0;
  fake.onSubmit = () => { pastes += 1; };
  const callerEnv = { ...env("block:caller"), HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".data") };
  const opts = { env: callerEnv, target, prompt: "hello", noWait: true };
  // The peer was started on "personal": its lease keeps the folder and the number that were checked then.
  const { leaseId } = await createPreSpawnLease({ hostId: fake.who.host_id, serverInstanceId: fake.who.instance_id,
    sessionId: "session:1", harness: "codex", cwd: process.cwd(), ephemeral: false, account: "personal" }, callerEnv);
  await updateLease(leaseId, { status: "active", blockId: target, spawnedPid: process.pid,
    spawnedStartSig: getProcessStartSignature(process.pid) }, callerEnv);
  const started = { blockId: target, harness: "codex", account: "personal", folder, usual: false, identity: "acct-personal", unchecked: false, pid: process.pid };
  writeAccountBinding(started, callerEnv);
  assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  assert.equal(pastes, 1);

  // Somebody else signs in to that folder. Nothing is pasted.
  signIn("acct-somebody");
  await assert.rejects(askPeer(fake, registry, opts), /signed in as somebody else than when this peer started\. Nothing was sent/);
  assert.equal(pastes, 1);
  // Hours later the lease has run out and the same program still runs there. The check has not.
  await updateLease(leaseId, { expiresAt: new Date(Date.now() - 1000).toISOString() }, callerEnv);
  await assert.rejects(askPeer(fake, registry, opts), /Nothing was sent/);
  assert.equal(pastes, 1);
  // With the right sign-in back, the prompt goes out again.
  signIn("acct-personal");
  assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  assert.equal(pastes, 2);
  // A record that can't be read is not "no record": nothing is sent.
  const { getStateRoot } = await import("../src/rex/state.js");
  writeFileSync(join(getStateRoot(callerEnv), "account-bindings", "block_acct.json"), "{half");
  await assert.rejects(askPeer(fake, registry, opts), /was started with can't be read.*Nothing was sent/);
  assert.equal(pastes, 2);
  // A record without the program's number still counts: a start that was interrupted is no way around the check.
  signIn("acct-somebody");
  writeAccountBinding({ ...started, pid: undefined }, callerEnv);
  await assert.rejects(askPeer(fake, registry, opts), /Nothing was sent/);
  // Another program in that pane that can be seen to use another folder is not that peer. (This test's own
  // process stands in for it, and it runs with another folder. Where that can't be seen, the record still counts.)
  writeAccountBinding({ ...started, pid: process.pid + 1 }, callerEnv);
  if (existsSync(`/proc/${process.pid}/environ`)) assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  else await assert.rejects(askPeer(fake, registry, opts), /Nothing was sent/);
  // A peer started as it is has nothing to compare with.
  writeAccountBinding({ ...started, identity: null, unchecked: true }, callerEnv);
  const before = pastes;
  assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  assert.equal(pastes, before + 1);
  // A prompt renews the record and notes the program that runs in the pane now.
  signIn("acct-personal");
  writeAccountBinding({ ...started, pid: undefined }, callerEnv);
  assert.equal((await askPeer(fake, registry, opts)).status, "delivered");
  const { readAccountBinding } = await import("../src/rex/state.js");
  const renewed = readAccountBinding(target, callerEnv);
  assert.equal(renewed.state === "found" ? renewed.binding.pid : null, process.pid);
});

test("A queued timeout is retrievable and removes only its own edge", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { reserveWaitEdge, readRequestRecord, releaseWaitEdge, readJsonIfExists } = await import("../src/rex/state.js");
  add("aider", "block:busy", process.cwd());
  const e = env("block:caller");
  const graph = join(e.REX_AGENTS_STATE_DIR, "wait-graph.json");
  const ids = () => readJsonIfExists<{ edges: { requestId: string }[] }>(graph)!.edges.map(v => v.requestId);
  await reserveWaitEdge({ requestId: "first", callerNode: "block:other", targetBlockId: "block:busy", state: "queued" }, e);
  const out = await askPeer(fake, registry, { target: "block:busy", prompt: "ping", waitIdleMs: 0, env: e });
  assert.equal(out.status, "timed_out");
  assert.match(out.error!, /queue/);
  assert.equal(out.resumeCommand, undefined);
  assert.equal(readRequestRecord(out.requestId, e)?.deliveredAt, null);
  assert.deepEqual(ids(), ["first"]);
  await releaseWaitEdge("first", e);
  assert.deepEqual(ids(), []);
});

test("A failed initial ledger write releases the delivery queue", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { readJsonIfExists } = await import("../src/rex/state.js");
  add("aider", "block:busy", process.cwd());
  const e = env("block:caller");
  writeFileSync(join(e.REX_AGENTS_STATE_DIR, "requests"), "");
  await assert.rejects(askPeer(fake, registry, { target: "block:busy", prompt: "ping", env: e }), /EEXIST|ENOTDIR/);
  assert.deepEqual(readJsonIfExists(join(e.REX_AGENTS_STATE_DIR, "wait-graph.json")), { edges: [] });
});

test("Nested HERDR is excluded even when the inner agent reports idle via OSC", t => {
  const { fake, registry, add, env } = mockConversation(t);
  add("codex", "block:nested", process.cwd());
  for (const entry of [{ name: "herdr" }, { name: "wrapper", invoked_path: "/opt/bin/herdr" }]) {
    fake.processes.get("block:nested")!.ancestors = [{ ...entry, pid: 10 }];
    const discovery = discoverAgents(fake, registry, { env: env("block:caller") });
    assert.ok(!discovery.agents.some(a => a.blockId === "block:nested"));
  }
});

test("Screen replies require the original foreground PID and complete request-specific markers", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { waitForPeerRequest, extractFramedReply } = await import("../src/core/ask.js");
  const target = "block:demo";
  add("aider", target, process.cwd());
  const e = env("block:caller");
  const { requestId: id } = await askPeer(fake, registry, { target, prompt: "hello", env: e, noWait: true });
  for (const malformed of [
    `BEGIN-${id}\nanswer`, `BEGIN-${id}\nanswer\nEND-wrong`, `BEGIN-${id}\n \nEND-${id}`,
    `quoted BEGIN-${id}\nanswer\nEND-${id}`, `BEGIN-${id}\nanswer\nEND-${id} more`,
  ]) assert.equal(extractFramedReply(malformed, id), null);
  fake.screens.set(target, `BEGIN-${id}\nold answer\nEND-${id}\nask> `);
  fake.processes.get(target)!.foreground!.pid++;
  const pending = await waitForPeerRequest(fake, registry, id, { env: e, waitMs: 900 });
  assert.equal(pending.status, "running");
  assert.equal(pending.replyMarkdown, undefined);
});

test("SESSION-6 resume a framed answer despite a later approval, running turn, error or draft", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { waitForPeerRequest } = await import("../src/core/ask.js");
  const e = env("block:caller");
  for (const state of ["blocked", "working", "error", "idle", "replaced", "partial", "nested"]) {
    const target = "block:" + state;
    add("opencode", target, process.cwd());
    const { requestId: id } = await askPeer(fake, registry, { target, prompt: "hello", env: e, noWait: true });
    const reject = ["replaced", "partial", "nested"].includes(state);
    const proc = fake.processes.get(target)!;
    if (state === "replaced") proc.foreground!.pid++;
    if (state === "nested") proc.ancestors = [{ name: "herdr", pid: 1 }];
    fake.statuses.set(target, [{ state: reject ? "blocked" : state, app: "opencode", owner: { pid: proc.foreground!.pid } }]);
    const screen = `BEGIN-${id}\nfirst answer\nEND-${state === "partial" ? "wrong" : id}\nopencode > later draft`;
    fake.screens.set(target, screen);
    const result = await waitForPeerRequest(fake, registry, id, { env: e, waitMs: 1200 });
    assert.equal(result.status, reject ? "blocked" : "completed", state);
    assert.equal(result.replyMarkdown, reject ? undefined : "first answer", state);
    assert.equal(fake.screens.get(target), screen);
  }
});

test("SESSION-7 a child cannot change repository by starting in another directory", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const e = env("block:a");
  // The outer caller deliberately selected a different repository. The recipient
  // runs its child CLI back in the first checkout, where C would be discoverable.
  const other = join(e.REX_AGENTS_STATE_DIR, "other");
  mkdirSync(other);
  execFileSync("git", ["init", "-q", other]);
  add("claude", "block:a", process.cwd());
  add("codex", "block:b", other);
  add("aider", "block:c", process.cwd());
  const first = await askPeer(fake, registry, { target: "block:b", prompt: "consult", env: e,
    noWait: true, allowCrossRepo: true, maxDepth: 2 });
  assert.equal(first.status, "delivered");
  let sent = false;
  fake.onSubmit = () => { sent = true; };
  await assert.rejects(askPeer(fake, registry, { target: "block:c", prompt: "hello", env: env("block:b"),
    noWait: true, parentRequestId: first.requestId }), /parent.*repository/i);
  assert.equal(sent, false);
});

test("SESSION-8 empty max depth defaults to one without accepting zero or invalid limits", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const target = "block:depth";
  add("aider", target, process.cwd());
  const ask = (limit: string, depth = "0") => askPeer(fake, registry, { target, prompt: "hello", noWait: true,
    env: { ...env("block:caller"), REX_AGENTS_MAX_DEPTH: limit, REX_AGENTS_DEPTH: depth } });
  for (const bad of ["0", "-1", "abc", "1.5"]) await assert.rejects(ask(bad), /positive integer/);
  assert.equal((await ask("")).status, "delivered");
  await assert.rejects(ask("", "1"), /Refusing nested/);
});

test("SESSION-9 defer screen recovery while a tool owns the foreground, then resume the same ID", async t => {
  const { fake, registry, add, env } = mockConversation(t);
  const { waitForPeerRequest } = await import("../src/core/ask.js");
  const target = "block:busy";
  add("opencode", target, process.cwd());
  const e = env("block:caller");
  let sends = 0;
  fake.onSubmit = () => { sends++; };
  const { requestId } = await askPeer(fake, registry, { target, prompt: "hello", env: e, noWait: true });
  const original = fake.processes.get(target)!;
  fake.processes.set(target, { foreground: { name: "tool", pid: process.pid + 1 }, ancestors: [original.foreground!] });
  fake.screens.set(target, `BEGIN-${requestId}\nanswer\nEND-${requestId}\n`);
  const pending = await waitForPeerRequest(fake, registry, requestId, { env: e, waitMs: 800 });
  assert.equal(pending.status, "running");
  assert.equal(pending.replyMarkdown, undefined);
  fake.processes.set(target, original);
  const complete = await waitForPeerRequest(fake, registry, requestId, { env: e, waitMs: 2000 });
  assert.equal(complete.status, "completed");
  assert.equal(complete.replyMarkdown, "answer");
  assert.equal(sends, 1);
});
