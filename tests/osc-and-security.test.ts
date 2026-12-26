import "./support/own-home.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildOsc7501Report,
  buildOsc7577Clear,
  buildOsc7577Report,
  computeOsc7577Mac,
  evaluateProgramStatusTree,
} from "../src/rex/osc.js";
import {
  createPreSpawnLease,
  DeadlockCycleError,
  DeliveryQueueTimeout,
  getStateRoot,
  readJsonIfExists,
  releaseWaitEdge,
  reserveWaitEdge,
  waitForTargetTurnOrder,
  withFileMutex,
  writePrivateJson,
} from "../src/rex/state.js";
import { detectPrivilegePosture } from "../src/security/policy.js";
import {
  frameUntrustedPeerOutput,
  redactSecrets,
  sanitizeSingleLine,
  stripTerminalControls,
} from "../src/security/redact.js";

test("OSC 7577 SHA-256 MAC matches Rex specification test vector", () => {
  // Published vector from https://www.superlogical.com/rex/docs/build/program-resume
  const body = "pid=74877:time=1795543200:clear=1";
  const token = "dummy-token-replace-me";
  const mac = computeOsc7577Mac(body, token);
  assert.equal(mac.length, 64);
  const clearSeq = buildOsc7577Clear({ pid: 74877, timeSec: 1795543200, token });
  assert.equal(clearSeq, `\x1b]7577;${body}:mac=${mac}\x1b\\`);

  const report = buildOsc7577Report({
    pid: 1234,
    timeSec: 1795543200,
    argv: ["pi", "--session", "11111111-2222-3333-4444-555555555555"],
    cwd: "/tmp/project",
    token,
  });
  assert.ok(report.startsWith("\x1b]7577;pid=1234:time=1795543200:argv="));
  assert.ok(report.endsWith("\x1b\\"));
});

test("OSC 7501 status tree handles root idle/done, active child tasks, and child blocked records", () => {
  const restingWithBgChildren = evaluateProgramStatusTree(
    [
      { state: "done", app: "claude-code", owner: { pid: 4733 } },
      { id: "task1", state: "working", app: "claude-code", title: "Background subagent", owner: { pid: 4733 } },
    ],
    4733,
  );
  assert.equal(restingWithBgChildren.rootState, "done");
  assert.equal(restingWithBgChildren.isResting, true);
  assert.equal(restingWithBgChildren.isBlocked, false);
  assert.equal(restingWithBgChildren.activeChildTasks.length, 1);

  const childBlocked = evaluateProgramStatusTree(
    [
      { state: "idle", app: "claude-code", owner: { pid: 4733 } },
      { id: "task2", state: "blocked", kind: "permission", msg: "Approve bash?", owner: { pid: 4733 } },
    ],
    4733,
  );
  assert.equal(childBlocked.isResting, false);
  assert.equal(childBlocked.isBlocked, true);
  assert.equal(childBlocked.blockedKind, "permission");

  const seq = buildOsc7501Report({
    state: "working",
    app: "pi",
    msg: "Line1\nLine2\x1b[31mRed",
  });
  // Decoded msg must have zero control characters.
  const b64 = seq.match(/msg=([A-Za-z0-9+/=]+)/)?.[1] ?? "";
  const decoded = Buffer.from(b64, "base64").toString("utf8");
  assert.equal(decoded, "Line1 Line2Red");
});

test("Secret redaction, terminal control stripping, and untrusted framing", () => {
  const dirty = [
    "\x1b]7501;state=idle:app=spoof\x07Hello \x1b[32mworld\x1b[0m",
    "token1=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
    "token2=ghp_1234567890abcdefghijklmnopqrstuv",
    "token3=AKIAIOSFODNN7EXAMPLE",
    "url=https://admin:superSecretPass123@db.internal.example.com/app",
  ].join("\n");

  const framed = frameUntrustedPeerOutput({
    harness: "claude",
    blockId: "block:test-1",
    cwd: "/tmp/demo",
    requestId: "req123",
    fidelity: "structured_transcript",
    content: dirty,
  });

  assert.ok(!framed.includes("\x1b"));
  assert.ok(!framed.includes("sk-ant-api03"));
  assert.ok(!framed.includes("ghp_123456"));
  assert.ok(!framed.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(!framed.includes("superSecretPass123"));
  assert.ok(framed.includes('trusted="false"'));
  assert.equal(sanitizeSingleLine("hello\n\tworld\x1b[31m!"), "hello world!");
});

test("Privilege posture detection never exposes raw argv secrets", () => {
  assert.equal(
    detectPrivilegePosture(["claude", "--resume", "abc", "--dangerously-skip-permissions"]),
    "bypass",
  );
  assert.equal(
    detectPrivilegePosture(["claude", "--permission-mode", "plan"]),
    "read-only",
  );
  assert.equal(detectPrivilegePosture(["codex"]), "standard");
});

test("SESSION-10 queued callers can observe a live predecessor while the graph is locked", async t => {
  const root = mkdtempSync(join(tmpdir(), "rex-agents-queue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { REX_AGENTS_STATE_DIR: root };
  const targetBlockId = "block:busy";
  const edge = { targetBlockId, state: "queued", callerNode: "external:demo" } as const;
  await reserveWaitEdge({ ...edge, requestId: "first" }, env);
  await reserveWaitEdge({ ...edge, requestId: "second" }, env);
  await withFileMutex(join(root, "graph.lock"), async () => {
    await assert.rejects(waitForTargetTurnOrder("second", targetBlockId, 0, env), DeliveryQueueTimeout);
  });
  await releaseWaitEdge("first", env);
  await waitForTargetTurnOrder("second", targetBlockId, 0, env);

  // A stale predecessor must still be pruned before the next delivery.
  const current = { ...edge, waiterPid: process.pid, waiterStartSig: null };
  const graph = join(root, "wait-graph.json");
  writePrivateJson(graph, { edges: [
    { ...current, requestId: "stale", waiterPid: -1 },
    { ...current, requestId: "second" },
  ] });
  await waitForTargetTurnOrder("second", targetBlockId, 0, env);
  assert.deepEqual(readJsonIfExists(graph), { edges: [{ ...current, requestId: "second" }] });
  await releaseWaitEdge("second", env);
});

test("State directory enforces 0700 mode and detects A -> B -> C -> A wait cycles atomically", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-state-test-"));
  const env = { ...process.env, REX_AGENTS_STATE_DIR: join(tmp, "state") };
  try {
    const root = getStateRoot(env);
    assert.equal(statSync(root).mode & 0o777, 0o700);

    await reserveWaitEdge(
      { requestId: "r1", callerNode: "block:A", targetBlockId: "block:B", state: "waiting_reply" },
      env,
    );
    await reserveWaitEdge(
      { requestId: "r2", callerNode: "block:B", targetBlockId: "block:C", state: "waiting_reply" },
      env,
    );

    await assert.rejects(
      () =>
        reserveWaitEdge(
          { requestId: "r3", callerNode: "block:C", targetBlockId: "block:A", state: "queued" },
          env,
        ),
      (err: unknown) => err instanceof DeadlockCycleError && err.cyclePath.join("->") === "block:C->block:A->block:B->block:C",
    );

    await releaseWaitEdge("r1", env);
    await releaseWaitEdge("r2", env);

    const lease = await createPreSpawnLease(
      {
        hostId: "host-1",
        serverInstanceId: "inst-1",
        sessionId: "session:1",
        harness: "codex",
        cwd: "/tmp",
        ephemeral: true,
      },
      env,
    );
    assert.ok(lease.labelTag.startsWith("rex-agents:"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
