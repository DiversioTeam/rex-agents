import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { agyAdapter } from "../src/adapters/agy.js";
import { aiderAdapter } from "../src/adapters/aider.js";
import { claudeAdapter } from "../src/adapters/claude.js";
import { codexAdapter } from "../src/adapters/codex.js";
import { createDeclarativeAdapter } from "../src/adapters/declarative.js";
import { matchesPeerRequestTurn } from "../src/adapters/helpers.js";
import { opencodeAdapter } from "../src/adapters/opencode.js";
import { piAdapter } from "../src/adapters/pi.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { HarnessAdapter } from "../src/adapters/types.js";
import { runHeadlessPeer } from "../src/core/spawn.js";
import { compareSemverDesc, parseArgOverrideString, resolveDangerousModeFlags, verifyAdapterConformance } from "../src/sdk.js";
import { detectPrivilegePosture } from "../src/security/policy.js";

const zshSnapshot = {
  blockId: "block:zsh",
  title: "",
  process: { foreground: { pid: 100, name: "zsh", argv0: "-zsh", cwd: "/tmp" }, ancestors: [] },
  statusRecords: [],
  resumeRecords: [],
};

test("Claude adapter passes conformance and extracts final end_turn reply ignoring tool_use & data-flow-records", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-claude-"));
  try {
    const txPath = join(tmp, "3d482e88-ff00-4892-af77-d8cb8f786607.jsonl");
    const records = [
      { type: "user", message: { role: "user", content: "[REX-AGENTS PEER REQUEST | request_id=req_abc]\nQuestion?" } },
      { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "Let me check a file first." }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
      { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "secret thought" }] } },
      { type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Final verified answer from Claude." }] } },
      { type: "data-flow-records" },
    ];
    writeFileSync(txPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    verifyAdapterConformance(claudeAdapter, {
      matchingProcessSnapshot: {
        blockId: "block:c1",
        title: "Claude",
        process: { foreground: { pid: 501, name: "claude", cwd: "/tmp" }, ancestors: [] },
        statusRecords: [{ state: "done", app: "claude-code", owner: { pid: 501 } }],
        resumeRecords: [{ program: "claude", rule: "claude", command: ["claude", "--resume", "3d482e88-ff00-4892-af77-d8cb8f786607"] }],
      },
      nonMatchingProcessSnapshot: zshSnapshot,
      sampleTranscriptRef: {
        adapterId: "claude",
        status: "ready",
        confidence: "exact",
        evidence: "test",
        path: txPath,
      },
      expectedMinTurns: 2,
      draftScreenSample: "❯ unsent",
      blockedScreenSample: "Yes, proceed",
      reply: { requestId: "req_abc", sinceCursor: { lineCount: 0 }, markdown: "Final verified answer from Claude." },
      readyScreenSample: "❯ Try \"edit app.ts\"\n",
    });

    const readRes = claudeAdapter.readTranscript(
      { adapterId: "claude", status: "ready", confidence: "exact", evidence: "test", path: txPath },
      { sinceCursor: { lineCount: 0 }, requestId: "req_abc" },
    );
    assert.equal(readRes.isIdle, true);
    assert.equal(readRes.matchedRequestTurnSeen, true);
    assert.equal(readRes.matchedReplyMarkdown, "Final verified answer from Claude.");

    // Verify human draft detection in classifyScreen
    assert.equal(claudeAdapter.classifyScreen('❯ Try "edit activities.py"').hasUnsentDraft, false);
    assert.equal(claudeAdapter.classifyScreen("❯ half typed human message").hasUnsentDraft, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex: the conversation that holds a request is found by that request, and two that hold it name nothing", async () => {
  const { findRolloutByRequest } = await import("../src/adapters/codex.js");
  const { utimesSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "rex-agents-codex-req-"));
  try {
    const env = { CODEX_HOME: home };
    const day = join(home, "sessions", "2026", "12", "26");
    const old = join(home, "sessions", "2026", "11", "02");
    mkdirSync(day, { recursive: true });
    mkdirSync(old, { recursive: true });
    const id = "ab".repeat(16);
    const other = "cd".repeat(16);
    const sent = Date.now();
    const talk = (file: string, lines: object[], when = sent + 5_000) => {
      writeFileSync(file, lines.map((r) => JSON.stringify(r)).join("\n") + "\n");
      utimesSync(file, when / 1000, when / 1000);
      return file;
    };
    const meta = (thread: string, parent: string | null = null) => ({ type: "session_meta", payload: { id: thread, cwd: "/srv/project", parent_thread_id: parent } });
    const user = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    const said = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
    let clock = sent;
    const look = (request = id, since = sent) => findRolloutByRequest(request, since, env, clock += 5_000);

    // A conversation begun weeks ago and taken up again holds it: the file stays where it was begun.
    const mine = talk(join(old, "rollout-2026-11-02T10-00-00-01a00000-0000-7000-8000-000000000001.jsonl"),
      [meta("01a00000-0000-7000-8000-000000000001"), user("earlier"), said("fine"), user(`request_id=${id}\nWhat is left?`)]);
    // One that only mentions the request, in an answer or in the middle of what a person wrote, does not hold it.
    talk(join(day, "rollout-2026-12-26T10-00-00-01a00000-0000-7000-8000-000000000002.jsonl"),
      [meta("01a00000-0000-7000-8000-000000000002"), user(`Tell me about request_id=${id}`), said(`request_id=${id}\nseen`)]);
    // A helper the agent started for it is not the conversation.
    talk(join(day, "rollout-2026-12-26T10-00-01-01a00000-0000-7000-8000-000000000003.jsonl"),
      [meta("01a00000-0000-7000-8000-000000000003", "01a00000-0000-7000-8000-000000000001"), user(`request_id=${id}\nWhat is left?`)]);
    // Another request, and one written before this one was sent.
    talk(join(day, "rollout-2026-12-26T10-00-02-01a00000-0000-7000-8000-000000000004.jsonl"),
      [meta("01a00000-0000-7000-8000-000000000004"), user(`request_id=${other}\nWhat is left?`)]);
    const before = talk(join(day, "rollout-2026-12-26T09-00-00-01a00000-0000-7000-8000-000000000005.jsonl"),
      [meta("01a00000-0000-7000-8000-000000000005"), user(`request_id=${id}\nWhat is left?`)], sent - 60_000);

    assert.equal(look(), mine);
    assert.equal(look("ef".repeat(16)), undefined, "a request nobody holds");
    assert.equal(look(id, sent + 60_000), undefined, "nothing changed since then");
    assert.equal(look(""), undefined);

    // Asked again within the second, the folder is not walked again.
    clock += 10_000;
    assert.equal(findRolloutByRequest(id, sent, env, clock), mine);
    assert.equal(findRolloutByRequest(id, sent, env, clock + 500), undefined);
    assert.equal(findRolloutByRequest(id, sent, env, clock + 1_500), mine);
    clock += 10_000;

    // Two that hold it: neither is named.
    utimesSync(before, (sent + 5_000) / 1000, (sent + 5_000) / 1000);
    assert.equal(look(), undefined);

    // The adapter says it found it, not that it is sure: whoever asked reads the request back out of it.
    rmSync(before);
    const snapshot = { blockId: "block:cx", title: "", process: { foreground: { pid: 601, name: "codex" }, ancestors: [] },
      statusRecords: [{ state: "idle" as const, app: "codex", owner: { pid: 601 } }], resumeRecords: [] };
    const detected = codexAdapter.detectProcess(snapshot)!;
    const at = (request: string) => codexAdapter.resolveTranscript(snapshot, detected, { env, request: { id: request, sentAtMs: sent } });
    assert.deepEqual(at("12".repeat(16)), { adapterId: "codex", status: "pending_first_turn", confidence: "none", evidence: "unmapped_fresh_or_closed_fd" });
    clock += 10_000;
    const second = "34".repeat(16);
    talk(mine, [meta("01a00000-0000-7000-8000-000000000001"), user(`request_id=${second}\nAnd now?`)]);
    assert.deepEqual(at(second), { adapterId: "codex", status: "ready", confidence: "inferred", evidence: "request_in_rollout",
      sessionId: "01a00000-0000-7000-8000-000000000001", path: mine });
    assert.equal(codexAdapter.resolveTranscript(snapshot, detected, { env }).confidence, "none", "nothing is looked for without a request");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Codex adapter passes conformance and reads final_answer + task_complete", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-codex-"));
  try {
    const txPath = join(tmp, "rollout-2026-12-17-01a285b9-a09f-7da3-82de-882260ce97ea.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "01a285b9-a09f-7da3-82de-882260ce97ea", cwd: "/tmp", parent_thread_id: null } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>skip</environment_context>" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "request_id=req_codex_1\nCheck schema" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Checking..." }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Codex final answer." }] } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ];
    writeFileSync(txPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    verifyAdapterConformance(codexAdapter, {
      matchingProcessSnapshot: {
        blockId: "block:cx1",
        title: "Codex",
        process: { foreground: { pid: 601, name: "codex", cwd: "/tmp" }, ancestors: [] },
        statusRecords: [{ state: "idle", app: "codex", owner: { pid: 601 } }],
        resumeRecords: [],
      },
      nonMatchingProcessSnapshot: zshSnapshot,
      sampleTranscriptRef: {
        adapterId: "codex",
        status: "ready",
        confidence: "exact",
        evidence: "test",
        path: txPath,
      },
      expectedMinTurns: 2,
      readyScreenSample: "› Ask Codex to do anything\n",
    });

    const readRes = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: txPath },
      { sinceCursor: { lineCount: 1 }, requestId: "req_codex_1" },
    );
    assert.equal(readRes.isIdle, true);
    assert.equal(readRes.matchedReplyMarkdown, "Codex final answer.");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Antigravity adapter dereferences truncated_fields from transcript_full.jsonl", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-agy-"));
  try {
    const compactPath = join(tmp, "transcript.jsonl");
    const fullPath = join(tmp, "transcript_full.jsonl");

    writeFileSync(
      compactPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "request_id=req_agy_99\nReview RFC" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file" }] }),
        JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "file data" }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Truncated preview...",
          truncated_fields: ["content"],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "request_id=req_agy_99\nReview RFC" }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Full untruncated Antigravity review payload!",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    verifyAdapterConformance(agyAdapter, {
      matchingProcessSnapshot: {
        blockId: "block:ag1",
        title: "",
        process: {
          foreground: { pid: 700, name: "git", cwd: "/tmp" },
          ancestors: [{ pid: 699, name: "agy", cwd: "/tmp" }],
        },
        statusRecords: [{ state: "working", app: "antigravity", owner: { pid: 699 } }],
        resumeRecords: [],
      },
      nonMatchingProcessSnapshot: zshSnapshot,
      sampleTranscriptRef: {
        adapterId: "agy",
        status: "ready",
        confidence: "exact",
        evidence: "test",
        path: compactPath,
        secondaryPath: fullPath,
      },
      expectedMinTurns: 2,
      readyScreenSample: "> Auto mode: edits & safe commands auto-approved\n",
    });

    const res = agyAdapter.readTranscript(
      {
        adapterId: "agy",
        status: "ready",
        confidence: "exact",
        evidence: "test",
        path: compactPath,
        secondaryPath: fullPath,
      },
      { sinceCursor: { lastStepIndex: 0 }, requestId: "req_agy_99" },
    );
    assert.equal(res.isIdle, true);
    assert.equal(res.matchedReplyMarkdown, "Full untruncated Antigravity review payload!");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Pi adapter walks active parentId branch (ignoring abandoned fork branches) and semver sorts installs", () => {
  assert.ok(compareSemverDesc("pi-1.10.0", "pi-1.9.0") < 0);

  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-pi-"));
  try {
    const txPath = join(tmp, "2026-12-17_piuuid.jsonl");
    const lines = [
      { type: "session", cwd: "/tmp" },
      { id: "u1", parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text: "request_id=req_pi_1\nHello" }] } },
      { id: "a_abandoned", parentId: "u1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Abandoned branch answer" }] } },
      { id: "a_active", parentId: "u1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Active branch Pi answer" }] } },
    ];
    writeFileSync(txPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    verifyAdapterConformance(piAdapter, {
      matchingProcessSnapshot: {
        blockId: "block:pi1",
        title: "pi",
        process: {
          foreground: { pid: 801, name: "node", script: "/opt/pi-fixture/.local/share/pi-1.9.0/cli.js", cwd: "/tmp" },
          ancestors: [],
        },
        statusRecords: [{ state: "idle", app: "pi", owner: { pid: 801 } }],
        resumeRecords: [],
      },
      nonMatchingProcessSnapshot: zshSnapshot,
      sampleTranscriptRef: {
        adapterId: "pi",
        status: "ready",
        confidence: "exact",
        evidence: "test",
        path: txPath,
      },
      expectedMinTurns: 2,
      readyScreenSample: "──────────\n\n──────────\nfixture",
    });

    const res = piAdapter.readTranscript(
      { adapterId: "pi", status: "ready", confidence: "exact", evidence: "test", path: txPath },
      { sinceCursor: { entryCount: 1 }, requestId: "req_pi_1" },
    );
    assert.equal(res.turns.length, 2);
    assert.equal(res.matchedReplyMarkdown, "Active branch Pi answer");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("OpenCode, Aider, and Declarative JSON adapters pass conformance", () => {
  verifyAdapterConformance(opencodeAdapter, {
    matchingProcessSnapshot: {
      blockId: "block:oc1",
      title: "",
      process: { foreground: { pid: 901, name: "opencode", cwd: "/tmp" }, ancestors: [] },
      statusRecords: [],
      resumeRecords: [],
    },
    nonMatchingProcessSnapshot: zshSnapshot,
    readyScreenSample: "opencode >\n",
  });

  verifyAdapterConformance(aiderAdapter, {
    matchingProcessSnapshot: {
      blockId: "block:ai1",
      title: "",
      process: { foreground: { pid: 902, name: "aider", cwd: "/tmp" }, ancestors: [] },
      statusRecords: [],
      resumeRecords: [],
    },
    nonMatchingProcessSnapshot: zshSnapshot,
    readyScreenSample: "ask> \n",
  });

  const goose = createDeclarativeAdapter({
    schemaVersion: 1,
    id: "goose",
    displayName: "Goose CLI",
    binaryNames: ["goose"],
    osc7501AppNames: ["goose"],
    readyPromptRegex: "^goose>",
  });
  verifyAdapterConformance(goose, {
    matchingProcessSnapshot: {
      blockId: "block:g1",
      title: "",
      process: { foreground: { pid: 903, name: "goose", cwd: "/tmp" }, ancestors: [] },
      statusRecords: [],
      resumeRecords: [],
    },
    nonMatchingProcessSnapshot: zshSnapshot,
    readyScreenSample: "goose> \n",
  });

  // Local binary override pointing to a symlinked JS entrypoint (`.mjs`) resolves to `[node, <realpath>, ...]`
  // on launch; feeding that exact launched executable + script back into `detectProcess` MUST match while
  // an unrelated Node script stays rejected!
  const symTmp = mkdtempSync(join(tmpdir(), "rex-agents-symlink-override-"));
  try {
    const targetScript = join(symTmp, "worker-entry.mjs");
    const otherScript = join(symTmp, "other-entry.mjs");
    const symlinkBin = join(symTmp, "aider-stable");
    writeFileSync(targetScript, "#!/usr/bin/env node\n", { mode: 0o755 });
    writeFileSync(otherScript, "#!/usr/bin/env node\n", { mode: 0o755 });
    symlinkSync(targetScript, symlinkBin);

    const symEnv: NodeJS.ProcessEnv = { ...process.env, AIDER_CLI_PATH: symlinkBin };
    const plan = aiderAdapter.buildInteractiveLaunch({
      cwd: symTmp,
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: symEnv,
    });
    assert.equal(plan.command[0], process.execPath);
    assert.ok(plan.command[1]?.endsWith("worker-entry.mjs"));

    const roundTrip = aiderAdapter.detectProcess({
      blockId: "block:aider-sym",
      title: "",
      process: {
        foreground: {
          pid: 904,
          name: basename(plan.command[0]),
          path: plan.command[0],
          script: plan.command[1],
          cwd: symTmp,
        },
        ancestors: [],
      },
      statusRecords: [],
      resumeRecords: [],
      env: symEnv,
      isRemoteHost: false,
    });
    assert.equal(roundTrip?.adapterId, "aider");
    assert.equal(roundTrip?.harnessPid, 904);

    const unrelatedNode = aiderAdapter.detectProcess({
      blockId: "block:node-other",
      title: "",
      process: {
        foreground: {
          pid: 905,
          name: basename(plan.command[0]),
          path: plan.command[0],
          script: otherScript,
          cwd: symTmp,
        },
        ancestors: [],
      },
      statusRecords: [],
      resumeRecords: [],
      env: symEnv,
      isRemoteHost: false,
    });
    assert.equal(unrelatedNode, null);
  } finally {
    rmSync(symTmp, { recursive: true, force: true });
  }
});

test("Dangerous mode emits explicit per-harness flags only when opted in and supports env/config overrides", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-dangerous-"));
  try {
    const fakeBinDir = join(tmp, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    for (const name of ["claude", "codex", "agy", "pi", "opencode", "aider", "goose"]) {
      const p = join(fakeBinDir, name);
      writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: fakeBinDir,
      XDG_CONFIG_HOME: join(tmp, "xdg-empty"),
      CLAUDE_CLI_PATH: join(fakeBinDir, "claude"),
      CODEX_CLI_PATH: join(fakeBinDir, "codex"),
      AGY_CLI_PATH: join(fakeBinDir, "agy"),
      PI_CLI_PATH: join(fakeBinDir, "pi"),
      OPENCODE_CLI_PATH: join(fakeBinDir, "opencode"),
      AIDER_CLI_PATH: join(fakeBinDir, "aider"),
    };

    const expectations: Array<{
      adapter: typeof claudeAdapter;
      expectedInteractive: string[];
      expectedHeadless: string[];
    }> = [
      { adapter: claudeAdapter, expectedInteractive: ["--dangerously-skip-permissions"], expectedHeadless: ["--dangerously-skip-permissions"] },
      { adapter: codexAdapter, expectedInteractive: ["--dangerously-bypass-approvals-and-sandbox"], expectedHeadless: ["--dangerously-bypass-approvals-and-sandbox"] },
      { adapter: agyAdapter, expectedInteractive: ["--dangerously-skip-permissions"], expectedHeadless: ["--dangerously-skip-permissions"] },
      { adapter: piAdapter, expectedInteractive: ["--approve"], expectedHeadless: ["--approve"] },
      { adapter: opencodeAdapter, expectedInteractive: [], expectedHeadless: [] },
      { adapter: aiderAdapter, expectedInteractive: ["--yes-always"], expectedHeadless: ["--yes-always"] },
    ];

    for (const { adapter, expectedInteractive, expectedHeadless } of expectations) {
      const defPlan = adapter.buildInteractiveLaunch({
        cwd: tmp,
        permissionProfile: "default",
        subagentPolicy: "allow",
        env: baseEnv,
      });
      assert.equal(defPlan.dangerousModeApplied, false, `${adapter.id} default must not enable dangerous mode`);
      assert.deepEqual(defPlan.dangerousFlagsUsed, []);

      const roPlan = adapter.buildInteractiveLaunch({
        cwd: tmp,
        permissionProfile: "read-only",
        subagentPolicy: "allow",
        env: baseEnv,
      });
      assert.equal(roPlan.dangerousModeApplied, false, `${adapter.id} read-only must not enable dangerous mode`);

      const dangerPlan = adapter.buildInteractiveLaunch({
        cwd: tmp,
        permissionProfile: "dangerous",
        subagentPolicy: "allow",
        env: baseEnv,
      });
      assert.deepEqual(dangerPlan.dangerousFlagsUsed, expectedInteractive);
      assert.equal(dangerPlan.dangerousModeApplied, expectedInteractive.length > 0);
      for (const flag of expectedInteractive) {
        assert.ok(dangerPlan.command.includes(flag), `${adapter.id} interactive must include ${flag}`);
      }

      if (adapter.buildHeadlessExec) {
        const hDanger = adapter.buildHeadlessExec({
          cwd: tmp,
          prompt: "hello",
          permissionProfile: "dangerous",
          subagentPolicy: "allow",
          env: baseEnv,
        });
        assert.deepEqual(hDanger.dangerousFlagsUsed, expectedHeadless);
        assert.equal(hDanger.dangerousModeApplied, expectedHeadless.length > 0);
        for (const flag of expectedHeadless) {
          assert.ok(hDanger.args.includes(flag), `${adapter.id} headless must include ${flag}`);
        }
        if (adapter.id === "aider") {
          assert.equal(hDanger.args.includes("ask"), false, "aider dangerous headless must not force ask mode");
          assert.ok(hDanger.args.includes("--no-restore-chat-history"), "aider headless must pass --no-restore-chat-history");
          assert.equal(hDanger.args.includes("--restore-chat-history"), false);
          assert.equal(hDanger.args.includes("false"), false, "aider must not pass positional false filename");
        }
        if (adapter.id === "opencode") {
          const hRo = adapter.buildHeadlessExec({
            cwd: tmp,
            prompt: "Summarize the README",
            permissionProfile: "read-only",
            subagentPolicy: "allow",
            env: baseEnv,
          });
          const hDef = adapter.buildHeadlessExec({
            cwd: tmp,
            prompt: "Summarize the README",
            permissionProfile: "default",
            subagentPolicy: "allow",
            env: baseEnv,
          });
          assert.equal(hRo.readOnlyEnforced, false);
          assert.match(hRo.args[hRo.args.length - 1] ?? "", /^READ-ONLY REQUEST:.*Summarize the README$/s);
          assert.equal(hDef.args[hDef.args.length - 1], "Summarize the README");
        }
      }
    }

    // Declarative JSON adapter supports dangerousArgs & dangerousHeadlessArgs without splitting flag/value pairs
    const goose = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "goose",
      displayName: "Goose CLI",
      binaryNames: ["goose"],
      dangerousArgs: ["--auto-approve"],
      dangerousHeadlessArgs: ["--auto-approve", "--no-confirm"],
      headless: { args: ["run", "--text", "{prompt}"], promptMode: "last_arg", outputFormat: "text" },
    });
    const gInt = goose.buildInteractiveLaunch({
      cwd: tmp,
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(gInt.dangerousFlagsUsed, ["--auto-approve"]);
    const gHead = goose.buildHeadlessExec!({
      cwd: tmp,
      prompt: "hello",
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(gHead.dangerousFlagsUsed, ["--auto-approve", "--no-confirm"]);
    assert.deepEqual(gHead.args, ["run", "--auto-approve", "--no-confirm", "--text", "hello"]);

    // Legacy declarative manifest without `{prompt}` keeps trailing `--text` adjacent to prompt
    const gooseLegacy = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "goose-legacy",
      displayName: "Goose Legacy",
      binaryNames: ["goose"],
      dangerousArgs: ["--auto-approve"],
      headless: { args: ["run", "--text"], promptMode: "last_arg", outputFormat: "text" },
    });
    const gLegacyHead = gooseLegacy.buildHeadlessExec!({
      cwd: tmp,
      prompt: "hello",
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(gLegacyHead.args, ["run", "--auto-approve", "--text", "hello"]);

    // `--` end-of-options boundary keeps profile flags before `--` in interactive and headless launches
    const delimited = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "delimited",
      displayName: "Delimited CLI",
      binaryNames: ["goose"],
      interactiveArgs: ["session", "--"],
      readOnlyArgs: ["--read-only"],
      dangerousArgs: ["--auto-approve"],
      headless: { args: ["run", "--", "{prompt}"], promptMode: "last_arg", outputFormat: "text" },
    });
    const delIntRo = delimited.buildInteractiveLaunch({
      cwd: tmp,
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(delIntRo.readOnlyEnforced, true);
    assert.deepEqual(delIntRo.command.slice(1), ["session", "--read-only", "--"]);
    const delIntDanger = delimited.buildInteractiveLaunch({
      cwd: tmp,
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(delIntDanger.dangerousModeApplied, true);
    assert.deepEqual(delIntDanger.command.slice(1), ["session", "--auto-approve", "--"]);
    const delRo = delimited.buildHeadlessExec!({
      cwd: tmp,
      prompt: "-v --help",
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(delRo.readOnlyEnforced, true);
    assert.deepEqual(delRo.args, ["run", "--read-only", "--", "-v --help"]);
    const delDanger = delimited.buildHeadlessExec!({
      cwd: tmp,
      prompt: "-v --help",
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(delDanger.args, ["run", "--auto-approve", "--", "-v --help"]);

    // Dollar replacement patterns (`$&`, `$$`) are preserved verbatim during `{prompt}` substitution
    const dollarPrompt = "Explain $& and $$ in JavaScript";
    const dollarSplit = goose.buildHeadlessExec!({
      cwd: tmp,
      prompt: dollarPrompt,
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(dollarSplit.args, ["run", "--auto-approve", "--no-confirm", "--text", dollarPrompt]);

    const inlinePlaceholder = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "inline-placeholder",
      displayName: "Inline Placeholder CLI",
      binaryNames: ["goose"],
      dangerousArgs: ["--auto-approve"],
      headless: { args: ["run", "--text={prompt}"], promptMode: "last_arg", outputFormat: "text" },
    });
    const dollarInline = inlinePlaceholder.buildHeadlessExec!({
      cwd: tmp,
      prompt: dollarPrompt,
      permissionProfile: "dangerous",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.deepEqual(dollarInline.args, ["run", "--auto-approve", `--text=${dollarPrompt}`]);

    // Templated option value (`--text task={prompt}`) keeps `--text` paired with its value
    const templatedVal = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "templated-val",
      displayName: "Templated Val CLI",
      binaryNames: ["goose"],
      readOnlyArgs: ["--read-only"],
      headless: { args: ["run", "--text", "task={prompt}"], promptMode: "last_arg", outputFormat: "text" },
    });
    const templatedRo = templatedVal.buildHeadlessExec!({
      cwd: tmp,
      prompt: "hello",
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(templatedRo.readOnlyEnforced, true);
    assert.deepEqual(templatedRo.args, ["run", "--read-only", "--text", "task=hello"]);

    // Declarative headless adapters without readOnlyArgs still deliver read-only advisory instructions
    // across placeholder, trailing-arg, and stdin delivery while reporting `readOnlyEnforced: false`.
    const declRoPlaceholder = goose.buildHeadlessExec!({
      cwd: tmp,
      prompt: "Summarize the README",
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    const declDefPlaceholder = goose.buildHeadlessExec!({
      cwd: tmp,
      prompt: "Summarize the README",
      permissionProfile: "default",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(declRoPlaceholder.readOnlyEnforced, false);
    assert.match(declRoPlaceholder.args[declRoPlaceholder.args.length - 1] ?? "", /^READ-ONLY REQUEST:.*Summarize the README$/s);
    assert.equal(declDefPlaceholder.args[declDefPlaceholder.args.length - 1], "Summarize the README");

    const declStdin = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "decl-stdin",
      displayName: "Decl Stdin CLI",
      binaryNames: ["goose"],
      headless: { args: ["run"], promptMode: "stdin", outputFormat: "text" },
    });
    const declRoStdin = declStdin.buildHeadlessExec!({
      cwd: tmp,
      prompt: "Summarize the README",
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    const declDefStdin = declStdin.buildHeadlessExec!({
      cwd: tmp,
      prompt: "Summarize the README",
      permissionProfile: "default",
      subagentPolicy: "allow",
      env: baseEnv,
    });
    assert.equal(declRoStdin.readOnlyEnforced, false);
    assert.match(declRoStdin.stdinPrompt ?? "", /^READ-ONLY REQUEST:.*Summarize the README$/s);
    assert.equal(declDefStdin.stdinPrompt, "Summarize the README");

    // Override precedence: env var > mode-0600 config.json > default; world-writable config ignored
    const xdgDir = join(tmp, "xdg");
    mkdirSync(join(xdgDir, "rex-agents"), { recursive: true, mode: 0o700 });
    const cfgPath = join(xdgDir, "rex-agents", "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ dangerousArgs: { claude: ["--permission-mode", "bypassPermissions"], opencode: ["--auto-allow"] } }),
      { mode: 0o600 },
    );
    const fromCfg = resolveDangerousModeFlags({
      adapterId: "claude",
      defaultFlags: ["--dangerously-skip-permissions"],
      env: { XDG_CONFIG_HOME: xdgDir },
    });
    assert.equal(fromCfg.source, "user_config");
    assert.deepEqual(fromCfg.flags, ["--permission-mode", "bypassPermissions"]);

    const fromEnv = resolveDangerousModeFlags({
      adapterId: "claude",
      defaultFlags: ["--dangerously-skip-permissions"],
      env: {
        XDG_CONFIG_HOME: xdgDir,
        REX_AGENTS_DANGEROUS_ARGS_CLAUDE: '["--custom-flag","--no-prompt"]',
      },
    });
    assert.equal(fromEnv.source, "env_override");
    assert.deepEqual(fromEnv.flags, ["--custom-flag", "--no-prompt"]);
    assert.deepEqual(parseArgOverrideString('--mode "full auto" --yes'), ["--mode", "full auto", "--yes"]);
    assert.deepEqual(parseArgOverrideString('["--label","","--auto-approve"]'), ["--label", "", "--auto-approve"]);
    assert.deepEqual(parseArgOverrideString('--label "" --auto-approve'), ["--label", "", "--auto-approve"]);

    // Hyphenated and underscored declarative adapter IDs map to distinct env override variables
    const teamHyphen = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "team-cli",
      displayName: "Team Hyphen CLI",
      binaryNames: ["goose"],
      dangerousArgs: ["--hyphen-default"],
      headless: { args: ["run"], promptMode: "last_arg", outputFormat: "text" },
    });
    const teamUnderscore = createDeclarativeAdapter({
      schemaVersion: 1,
      id: "team_cli",
      displayName: "Team Underscore CLI",
      binaryNames: ["goose"],
      dangerousArgs: ["--underscore-default"],
      headless: { args: ["run"], promptMode: "last_arg", outputFormat: "text" },
    });
    const hyphenVar = teamHyphen.capabilities.dangerousMode!.envOverrideVar;
    const underscoreVar = teamUnderscore.capabilities.dangerousMode!.envOverrideVar;
    assert.notEqual(hyphenVar, underscoreVar);
    const overrideOnlyHyphenEnv = { ...baseEnv, [hyphenVar]: "--hyphen-override" };
    assert.deepEqual(
      teamHyphen.buildHeadlessExec!({
        cwd: tmp,
        prompt: "hi",
        permissionProfile: "dangerous",
        subagentPolicy: "allow",
        env: overrideOnlyHyphenEnv,
      }).dangerousFlagsUsed,
      ["--hyphen-override"],
    );
    assert.deepEqual(
      teamUnderscore.buildHeadlessExec!({
        cwd: tmp,
        prompt: "hi",
        permissionProfile: "dangerous",
        subagentPolicy: "allow",
        env: overrideOnlyHyphenEnv,
      }).dangerousFlagsUsed,
      ["--underscore-default"],
    );

    // World-writable config.json is ignored for security
    chmodSync(cfgPath, 0o666);
    const ignoredUnsafe = resolveDangerousModeFlags({
      adapterId: "claude",
      defaultFlags: ["--dangerously-skip-permissions"],
      env: { XDG_CONFIG_HOME: xdgDir },
    });
    assert.equal(ignoredUnsafe.source, "default");
    assert.deepEqual(ignoredUnsafe.flags, ["--dangerously-skip-permissions"]);

    // Privilege detector recognizes --yes-always and --sandbox=danger-full-access
    assert.equal(detectPrivilegePosture(["aider", "--yes-always"]), "bypass");
    assert.equal(detectPrivilegePosture(["codex", "--sandbox=danger-full-access"]), "bypass");

    // CLI surfaces effective dangerousMode in `adapters --json` and rejects conflicting flags
    const cliPath = resolve("dist/src/cli.js");
    const adaptersRun = spawnSync(process.execPath, [cliPath, "adapters", "--json"], {
      env: { ...baseEnv, REX_AGENTS_DANGEROUS_ARGS_OPENCODE: "--auto-yes" },
      encoding: "utf8",
    });
    assert.equal(adaptersRun.status, 0, adaptersRun.stderr);
    const parsedAdapters = JSON.parse(adaptersRun.stdout) as {
      adapters: Array<{ id: string; capabilities: { dangerousMode: { interactiveFlags: string[]; source: string } } }>;
    };
    const oc = parsedAdapters.adapters.find((a) => a.id === "opencode");
    assert.ok(oc);
    assert.deepEqual(oc.capabilities.dangerousMode.interactiveFlags, ["--auto-yes"]);
    assert.equal(oc.capabilities.dangerousMode.source, "env_override");

    const conflictRun = spawnSync(
      process.execPath,
      [cliPath, "fanout", "--harnesses", "claude", "--read-only", "--dangerous", "hi"],
      { env: baseEnv, encoding: "utf8" },
    );
    assert.notEqual(conflictRun.status, 0);
    assert.match(conflictRun.stderr, /Cannot combine --dangerous with --read-only/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Pre-change SDK HarnessAdapter without dangerousMode metadata remains compatible and rejects --dangerous explicitly", async () => {
  const legacyAdapter: HarnessAdapter = {
    id: "legacy-sdk",
    displayName: "Legacy SDK Harness",
    aliases: [],
    testedVersions: "0.1.0",
    capabilities: {
      interactiveTui: true,
      headlessExec: true,
      structuredTranscript: "none",
      osc7501Support: "none",
      sameCwdDisambiguation: "none",
      enforcesReadOnlyFlags: false,
      enforcesSubagentFlags: false,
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
      adapterId: "legacy-sdk",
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
    }),
    buildHeadlessExec: (opts) => ({
      executable: process.execPath,
      args: ["-e", "console.log('legacy-ok')"],
      cwd: opts.cwd,
      readOnlyEnforced: false,
      subagentPolicyEnforced: false,
      parseOutput: (stdout, _stderr, exitCode) => ({ ok: exitCode === 0, replyMarkdown: stdout.trim() }),
    }),
  };

  const registry = new AdapterRegistry([legacyAdapter]);

  const roRes = await runHeadlessPeer(registry, {
    harness: "legacy-sdk",
    cwd: process.cwd(),
    prompt: "ping",
    permissionProfile: "read-only",
  });
  assert.equal(roRes.ok, true);
  assert.equal(roRes.replyMarkdown, "legacy-ok");
  assert.equal(roRes.dangerousModeApplied, false);
  assert.deepEqual(roRes.dangerousFlagsUsed, []);

  await assert.rejects(
    () =>
      runHeadlessPeer(registry, {
        harness: "legacy-sdk",
        cwd: process.cwd(),
        prompt: "ping",
        permissionProfile: "dangerous",
      }),
    /does not declare support for --dangerous mode/,
  );
});

test("Paste-wrapped Claude turns, startup modal classifiers, Codex launch flags, and Codex task_complete errors", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rex-agents-modals-"));
  try {
    // 1. Leading <pasted_content> wrapper emitted by Claude Code matches anchored peer request turns,
    //    while mid-message <pasted_content> quotes still do NOT hijack an earlier request.
    assert.equal(
      matchesPeerRequestTurn(
        '\n\n<pasted_content id="9569">\n[REX-AGENTS PEER REQUEST | request_id=req_pasted_1]\nHello\n</pasted_content>',
        "req_pasted_1",
      ),
      true,
    );
    assert.equal(
      matchesPeerRequestTurn(
        'Earlier you pasted:\n<pasted_content id="9569">\n[REX-AGENTS PEER REQUEST | request_id=req_pasted_1]\n</pasted_content>',
        "req_pasted_1",
      ),
      false,
    );
    assert.equal(
      matchesPeerRequestTurn(
        "<USER_REQUEST>\n/plan [REX-AGENTS PEER REQUEST | request_id=req_agy_plan_1]\nHello\n</USER_REQUEST>",
        "req_agy_plan_1",
      ),
      true,
    );
    assert.equal(
      matchesPeerRequestTurn(
        "<USER_REQUEST>\n[REX-AGENTS PEER REQUEST | request_id=req_agy_1]\nHello\n</USER_REQUEST>",
        "req_agy_1",
      ),
      true,
    );
    assert.equal(
      matchesPeerRequestTurn(
        "<USER_REQUEST>\nFollow up on:\n[REX-AGENTS PEER REQUEST | request_id=req_agy_1]\n</USER_REQUEST>",
        "req_agy_1",
      ),
      false,
    );

    const claudeTx = join(tmp, "dd4191c2-494a-47ad-9d11-9b6f8e3aa915.jsonl");
    writeFileSync(
      claudeTx,
      [
        {
          type: "user",
          message: {
            role: "user",
            content:
              '\n\n<pasted_content id="9569">\n[REX-AGENTS PEER REQUEST | request_id=b7e02caaf56330d1a12e8dfffcb14fa4]\nQuestion?\n</pasted_content>',
          },
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Answer settled cleanly after pasted turn." }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const claudeRead = claudeAdapter.readTranscript(
      { adapterId: "claude", status: "ready", confidence: "exact", evidence: "test", path: claudeTx },
      { requestId: "b7e02caaf56330d1a12e8dfffcb14fa4" },
    );
    assert.equal(claudeRead.matchedRequestTurnSeen, true);
    assert.equal(claudeRead.matchedReplyFinalized, true);
    assert.equal(claudeRead.matchedReplyMarkdown, "Answer settled cleanly after pasted turn.");

    // 2. Codex launch disables startup update checks; classifyScreen catches update modal and numbered menus.
    const fakeCodexBin = join(tmp, "codex");
    writeFileSync(fakeCodexBin, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(fakeCodexBin, 0o755);
    const codexEnv = { ...process.env, CODEX_CLI_PATH: fakeCodexBin };
    const codexInt = codexAdapter.buildInteractiveLaunch({
      cwd: tmp,
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: codexEnv,
    });
    const cIdx = codexInt.command.indexOf("-c");
    assert.ok(cIdx > 0 && codexInt.command[cIdx + 1] === "check_for_update_on_startup=false");
    const codexHead = codexAdapter.buildHeadlessExec!({
      cwd: tmp,
      prompt: "hi",
      permissionProfile: "read-only",
      subagentPolicy: "allow",
      env: codexEnv,
    });
    const hcIdx = codexHead.args.indexOf("-c");
    assert.ok(hcIdx >= 0 && codexHead.args[hcIdx + 1] === "check_for_update_on_startup=false");

    const codexUpdateModal = [
      "Update available · 0.178.0 -> 0.179.0",
      "› 1. Update now (runs `brew upgrade --cask codex`)",
      "  2. Skip",
      "  3. Skip until next version",
      "enter continue · esc skip",
    ].join("\n");
    const codexClass = codexAdapter.classifyScreen(codexUpdateModal);
    assert.equal(codexClass.state, "dialog_blocked");
    assert.equal(codexClass.reason, "update_modal");
    assert.equal(codexAdapter.classifyScreen("› 1. Choose an option").state, "unknown");
    // Normal conversation text mentioning "Update available" above an idle prompt must remain ready!
    const codexIdleWithUpdateText = [
      "I noticed an Update available banner in brew output earlier.",
      "› Ask Codex to do anything",
    ].join("\n");
    assert.equal(codexAdapter.classifyScreen(codexIdleWithUpdateText).state, "ready");

    // 3. Codex rollout task_complete.error surfaces matchedReplyError instead of stalling.
    const codexTx = join(tmp, "rollout-2026-12-18T15-58-53-01a28af3-59aa-72d0-a4d9-ee8b05e4f114.jsonl");
    writeFileSync(
      codexTx,
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[REX-AGENTS PEER REQUEST | request_id=req_codex_quota]\nHi" }],
          },
        },
        {
          type: "event_msg",
          payload: {
            type: "task_complete",
            last_agent_message: null,
            error: { message: "You’ve hit your usage limit. Try again at 11:37 PM." },
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const codexRead = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: codexTx },
      { requestId: "req_codex_quota" },
    );
    assert.equal(codexRead.matchedRequestTurnSeen, true);
    assert.equal(codexRead.matchedReplyFinalized, false);
    assert.match(codexRead.matchedReplyError ?? "", /hit your usage limit/);

    // 3b. Transient mid-turn event_msg error stays pending until turn finishes:
    //     - while still in flight: matchedReplyError is undefined
    //     - if task_complete succeeds with a reply: clears cleanly
    //     - if task_complete ends with last_agent_message: null: promotes pending error
    const codexTransientInFlightTx = join(tmp, "rollout-transient-inflight.jsonl");
    writeFileSync(
      codexTransientInFlightTx,
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[REX-AGENTS PEER REQUEST | request_id=req_retry]\nHi" }],
          },
        },
        {
          type: "event_msg",
          payload: { type: "error", message: "Transient stream reconnect" },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const inFlightRead = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: codexTransientInFlightTx },
      { requestId: "req_retry" },
    );
    assert.equal(inFlightRead.matchedRequestTurnSeen, true);
    assert.equal(inFlightRead.matchedReplyFinalized, false);
    assert.equal(inFlightRead.matchedReplyError, undefined, "in-flight transient error must not abort turn early");

    const codexTransientRecoveredTx = join(tmp, "rollout-transient-recovered.jsonl");
    writeFileSync(
      codexTransientRecoveredTx,
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[REX-AGENTS PEER REQUEST | request_id=req_retry]\nHi" }],
          },
        },
        { type: "event_msg", payload: { type: "error", message: "Transient stream reconnect" } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "Recovered cleanly." }],
          },
        },
        { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Recovered cleanly." } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const recoveredRead = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: codexTransientRecoveredTx },
      { requestId: "req_retry" },
    );
    assert.equal(recoveredRead.matchedReplyFinalized, true);
    assert.equal(recoveredRead.matchedReplyMarkdown, "Recovered cleanly.");
    assert.equal(recoveredRead.matchedReplyError, undefined);

    const codexTransientFailedTx = join(tmp, "rollout-transient-failed.jsonl");
    writeFileSync(
      codexTransientFailedTx,
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[REX-AGENTS PEER REQUEST | request_id=req_retry]\nHi" }],
          },
        },
        { type: "event_msg", payload: { type: "error", message: "Fatal backend disconnect" } },
        { type: "event_msg", payload: { type: "task_complete", last_agent_message: null } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const failedAfterErrRead = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: codexTransientFailedTx },
      { requestId: "req_retry" },
    );
    assert.equal(failedAfterErrRead.matchedReplyFinalized, false);
    assert.match(failedAfterErrRead.matchedReplyError ?? "", /Fatal backend disconnect/);

    // 3c. Bare turn_aborted without reason/message still surfaces a non-empty matchedReplyError.
    const codexBareAbortTx = join(tmp, "rollout-bare-abort.jsonl");
    writeFileSync(
      codexBareAbortTx,
      [
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "[REX-AGENTS PEER REQUEST | request_id=req_abort]\nHi" }],
          },
        },
        { type: "event_msg", payload: { type: "turn_aborted" } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const bareAbortRead = codexAdapter.readTranscript(
      { adapterId: "codex", status: "ready", confidence: "exact", evidence: "test", path: codexBareAbortTx },
      { requestId: "req_abort" },
    );
    assert.equal(bareAbortRead.matchedReplyFinalized, false);
    assert.equal(bareAbortRead.matchedReplyError, "turn aborted");

    // 4. Antigravity workspace trust prompt is classified as dialog_blocked (NOT ready!).
    const agyTrustModal = [
      "Accessing workspace:",
      "/tmp/demo-repo",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    const agyClass = agyAdapter.classifyScreen(agyTrustModal);
    assert.equal(agyClass.state, "dialog_blocked");
    assert.equal(agyClass.reason, "workspace_trust_dialog");
    assert.equal(agyAdapter.classifyScreen("> Yes, allow this").state, "unknown");

    // 5. Claude onboarding/menu dialogs are classified as dialog_blocked (NOT ready!).
    const claudeThemeModal = [
      "Choose the text style that looks best with your terminal",
      "❯ ✔ Auto (match terminal)",
      "  Dark mode",
    ].join("\n");
    assert.equal(claudeAdapter.classifyScreen(claudeThemeModal).state, "dialog_blocked");
    assert.equal(claudeAdapter.classifyScreen("❯ 1. Option one").state, "unknown");

    // 6. macOS pnpm `#!/bin/sh` wrapper shim for Pi reports foreground `bash`/`/bin/sh` with
    //    owner-matched Rex OSC 7501 (`app: "pi"`) or resume record (`program: "pi"`).
    const piShimDetected = piAdapter.detectProcess({
      blockId: "block:pi-shim",
      title: "",
      process: {
        foreground: {
          pid: 21311,
          name: "bash",
          path: "/bin/bash",
          argv0: "/bin/sh",
          cwd: tmp,
        },
        ancestors: [],
      },
      statusRecords: [
        {
          state: "idle",
          app: "pi",
          effective_app: "pi",
          owner: { pid: 21311, name: "bash" },
        },
      ],
      resumeRecords: [
        {
          owner: { pid: 21311, name: "bash" },
          program: "pi",
          rule: "pi-new",
          command: ["pi", "--continue"],
        },
      ],
    });
    assert.equal(piShimDetected?.adapterId, "pi");
    assert.equal(piShimDetected?.harnessPid, 21311);

    // Nested tmux pane forwarding Pi OSC must still be rejected by hasNestedMultiplexer!
    const piInsideTmux = piAdapter.detectProcess({
      blockId: "block:pi-tmux",
      title: "",
      process: {
        foreground: { pid: 500, name: "tmux", path: "/opt/homebrew/bin/tmux", argv0: "tmux", cwd: tmp },
        ancestors: [],
      },
      statusRecords: [{ state: "idle", app: "pi", effective_app: "pi", owner: { pid: 500, name: "tmux" } }],
      resumeRecords: [],
    });
    assert.equal(piInsideTmux, null, "nested tmux forwarding Pi OSC must not be detected as directly sendable");

    // macOS pnpm-wrapped Pi running a foreground subprocess (git) still matches via ancestors!
    const piShimSubproc = piAdapter.detectProcess({
      blockId: "block:pi-subproc",
      title: "",
      process: {
        foreground: { pid: 22000, name: "git", path: "/usr/bin/git", argv0: "git", cwd: tmp },
        ancestors: [{ pid: 21311, name: "bash", path: "/bin/bash", argv0: "/bin/sh", cwd: tmp }],
      },
      statusRecords: [{ state: "working", app: "pi", effective_app: "pi", owner: { pid: 21311, name: "bash" } }],
      resumeRecords: [{ owner: { pid: 21311, name: "bash" }, program: "pi", rule: "pi-new", command: ["pi"] }],
    });
    assert.equal(piShimSubproc?.adapterId, "pi");
    assert.equal(piShimSubproc?.harnessPid, 21311);
    assert.equal(piShimSubproc?.isForegroundItself, false);
    assert.equal(piShimSubproc?.foregroundChildName, "git");

    // Unrelated rule names starting with "pi" (e.g. "pico") must not match Pi.
    const picoRule = piAdapter.detectProcess({
      blockId: "block:pico",
      title: "",
      process: {
        foreground: { pid: 23000, name: "bash", path: "/bin/bash", argv0: "/bin/sh", cwd: tmp },
        ancestors: [],
      },
      statusRecords: [],
      resumeRecords: [{ owner: { pid: 23000, name: "bash" }, program: "pico", rule: "pico-editor", command: ["pico"] }],
    });
    assert.equal(picoRule, null);

    // Non-string errorMessage in Pi transcript must not throw in readTranscript.
    const piBadErrTx = join(tmp, "pi-bad-err.jsonl");
    writeFileSync(
      piBadErrTx,
      [
        {
          id: "u1",
          parentId: null,
          type: "message",
          message: { role: "user", content: "[REX-AGENTS PEER REQUEST | request_id=req_pi_err]\nHi" },
        },
        {
          id: "a1",
          parentId: "u1",
          type: "message",
          message: { role: "assistant", stopReason: "error", errorMessage: { code: 429 }, content: [] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const piErrRead = piAdapter.readTranscript(
      { adapterId: "pi", status: "ready", confidence: "exact", evidence: "test", path: piBadErrTx },
      { requestId: "req_pi_err" },
    );
    assert.equal(piErrRead.matchedReplyFinalized, false);
    assert.match(piErrRead.matchedReplyError ?? "", /stopReason="error"/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A declarative harness forwards selection flags and verifies its own editor", async () => {
  const { confirmPaste } = await import("../src/core/paste.js");
  const manifest = {
    schemaVersion: 1 as const, id: "acme", displayName: "Acme", binaryNames: ["acme"],
    envOverrideVar: "ACME_BIN", promptPrefix: "acme>", dialogBlockedRegex: "Allow tool",
    modelFlag: "-m", effortFlag: "--thinking", effortLevels: ["high", "low"],
    interactiveArgs: ["chat", "--", "data"],
    headless: { args: ["run", "--query", "{prompt}"], promptMode: "last_arg" as const, outputFormat: "text" as const },
  };
  const adapter = createDeclarativeAdapter(manifest);
  const options = { cwd: process.cwd(), env: { ACME_BIN: process.execPath }, permissionProfile: "default" as const,
    subagentPolicy: "allow" as const, model: "provider/large", effort: "high" };
  const selection = ["-m", "provider/large", "--thinking", "high"];
  assert.deepEqual(adapter.buildInteractiveLaunch(options).command.slice(1), ["chat", ...selection, "--", "data"]);
  assert.deepEqual(adapter.buildHeadlessExec!({ ...options, prompt: "question" }).args,
    ["run", ...selection, "--query", "question"]);
  assert.throws(() => adapter.buildInteractiveLaunch({ ...options, effort: "bad" }), /effort/);
  assert.throws(() => createDeclarativeAdapter({ ...manifest, modelFlag: "--flag value" }), /option flag/);
  assert.throws(() => createDeclarativeAdapter({ ...manifest, effortLevels: [] }), /effortLevels/);
  assert.equal(adapter.classifyScreen("starting").state, "unknown");
  assert.equal(adapter.classifyScreen("acme> draft").hasUnsentDraft, true);
  assert.equal(adapter.classifyScreen("Allow tool").state, "dialog_blocked");
  const text = "new question\nsecond line";
  const capture = () => "acme> old\nold response\nacme> " + text;
  const paste = { harness: adapter.id, parseComposer: adapter.readComposer, text, before: "acme> ", capture };
  await confirmPaste({ ...paste, recheck: capture });
  await assert.rejects(confirmPaste({ ...paste, recheck: () => capture() + "!" }), /changed/);
});

test("Aider and OpenCode recognize their own unsubmitted drafts and collapsed/wrapped input", async () => {
  const { confirmPaste } = await import("../src/core/paste.js");
  const text = "hello world\nnext line";
  const frame = (content: string) => "   ┃\n   ┃  " + content + "\n   ┃\n   ┃  Build · Small fixture\n   ╹▀▀▀▀▀▀▀\nfooter";
  for (const [adapter, before, after] of [
    [aiderAdapter, "ask>" + "\n".repeat(20), "ask> hello\nask> world\nask> next line"],
    [opencodeAdapter, frame('Ask anything… "Example"'), frame("[Pasted ~2 lines]")],
  ] as const) {
    assert.equal(adapter.classifyScreen(before).state, "ready");
    assert.equal(adapter.classifyScreen(before).hasUnsentDraft, false);
    assert.equal(adapter.classifyScreen(after).hasUnsentDraft, true);
    const capture = () => after;
    const args = { harness: adapter.id, text, before, capture, recheck: capture, parseComposer: adapter.readComposer };
    await confirmPaste(args);
    await assert.rejects(confirmPaste({ ...args, text: text + "\nextra", timeoutMs: 0 }), /verify/);
  }
  assert.equal(opencodeAdapter.classifyScreen("loading").state, "unknown");
  assert.equal(aiderAdapter.classifyScreen("Continue? (Y)es/(N)o" + "\n".repeat(20)).state, "dialog_blocked");
  const opts = { permissionProfile: "read-only" as const, subagentPolicy: "allow" as const,
    env: { AIDER_CLI_PATH: process.execPath }, cwd: process.cwd(), effort: "high" };
  for (const flags of [aiderAdapter.buildInteractiveLaunch(opts).command,
    aiderAdapter.buildHeadlessExec!({ ...opts, prompt: "test" }).args]) {
    assert.ok(flags.includes("--reasoning-effort"));
    assert.equal(flags[flags.indexOf("--reasoning-effort") + 1], "high");
  }
});

test("Manifest aliases cannot shadow an installed harness or another manifest", t => {
  const root = mkdtempSync(join(tmpdir(), "rex-alias-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "rex-agents", "adapters");
  mkdirSync(path, { recursive: true });
  for (const [id, alias] of [["one", "worker"], ["two", "CODEX"], ["worker", "another"]] as const) {
    writeFileSync(join(path, id + ".json"), JSON.stringify({
      schemaVersion: 1, id, displayName: id, aliases: [alias], binaryNames: [id],
    }), { mode: 0o600 });
  }
  const registry = new AdapterRegistry(undefined, { env: { XDG_CONFIG_HOME: root } });
  assert.equal(registry.get("worker")?.id, "one");
  assert.equal(registry.get("codex")?.id, "codex");
  assert.equal(registry.warnings.length, 2);
});

test("PASTE-5 blank rows cannot hide OpenCode approval or active work", () => {
  for (const [indicator, expected] of [["Allow access? [y/n]", "dialog_blocked"], ["esc to interrupt", "working"]]) {
    for (const padding of ["", "\n".repeat(20), "\r\n   ".repeat(25)]) {
      assert.equal(opencodeAdapter.classifyScreen("opencode >\n" + indicator + padding).state, expected);
    }
  }
});

test("PASTE-6 mode-specific Aider prompts separate quoted history from multiline drafts", () => {
  const quote = "> sample quote";
  for (const mode of ["ask", "code", "architect", "aider"]) {
    const empty = quote + "\n" + mode + "> ";
    assert.equal(aiderAdapter.classifyScreen(empty).hasUnsentDraft, false);
    const rows = ["hello", "> quote", "last"].map(text => mode + "> " + text).join("\n");
    const actual = aiderAdapter.readComposer!(quote + "\n" + rows);
    assert.equal(actual.outside, quote);
    assert.equal(actual.text, "hello\n> quote\nlast");
    assert.equal(aiderAdapter.classifyScreen(rows + "\n" + mode + "> ").hasUnsentDraft, true);
  }
  // Bare-mode output and bare continuations are indistinguishable.
  for (const draft of ["> hello\n> > quote\n> last", "> keep\n>", "ask> keep\n>", "ask> keep\n> continuation\nask>"]) {
    assert.equal(aiderAdapter.classifyScreen(draft).hasUnsentDraft, true);
  }
});

test("PASTE-6 a quote of two paragraphs above a named Aider editor is history, its bare `>` row included", async () => {
  // Rows as Rex gives them from Aider 0.86.2 with plain output, trailing spaces gone. The row between two
  // paragraphs of a quote is a bare `>`, which is also what an empty editor row in bare mode looks like.
  const { confirmPaste } = await import("../src/core/paste.js");
  const quote = "> sample quote, first paragraph\n>\n> sample quote, second paragraph";
  for (const mode of ["ask", "code", "architect", "aider"]) {
    // Named mode repeats its name on every row of a draft, blank ones too: a bare `>` there is never a draft.
    for (const editor of [mode + "> ", mode + ">"]) {
      const empty = aiderAdapter.readComposer!(quote + "\n" + editor);
      assert.deepEqual([empty.text, empty.outside], ["", quote]);
      assert.deepEqual(aiderAdapter.classifyScreen(quote + "\n" + editor), { state: "ready", hasUnsentDraft: false });
    }
    // A draft as it was captured: a quote, a blank row, and a blank last row.
    const draft = [" first line", " > quoted", "", " last", ""].map((row) => mode + ">" + row).join("\n");
    const held = aiderAdapter.readComposer!(quote + "\n" + draft);
    assert.deepEqual([held.text, held.outside], ["first line\n> quoted\n\nlast\n", quote]);
    assert.equal(aiderAdapter.classifyScreen(quote + "\n" + draft).hasUnsentDraft, true);
    // A quote that does not sit right above the editor, as after a real answer, was never in question.
    const answered = quote + "\n\nTokens: 1 sent, 1 received.\n\n" + mode + ">";
    assert.deepEqual(aiderAdapter.classifyScreen(answered), { state: "ready", hasUnsentDraft: false });

    // After a paste: what was pasted is the editor, the quote is not, and a change before Enter calls it off.
    const text = "one\n\ntwo";
    const pasted = quote + "\n" + [" one", "", " two"].map((row) => mode + ">" + row).join("\n");
    const paste = { harness: "aider", text, before: quote + "\n" + mode + ">", capture: () => pasted, parseComposer: aiderAdapter.readComposer!, timeoutMs: 0 };
    await confirmPaste({ ...paste, recheck: () => pasted });
    await assert.rejects(confirmPaste({ ...paste, recheck: () => pasted + "\n" + mode + "> more" }), /changed/);
  }
  // Rows of other kinds between them, or a bare editor under them, are kept as a possible draft, as before.
  for (const kept of [quote + "\n>", quote, "ask> keep\n>\nask>", "> keep\n>\ncode> x\nask>", ">\nask> keep\n>"]) {
    assert.equal(aiderAdapter.classifyScreen(kept).hasUnsentDraft, true, kept);
  }
  // In bare mode the same draft and a quote look alike. Nothing is pasted over either.
  const bare = "> first line\n> > quoted\n>\n> last\n>";
  assert.equal(aiderAdapter.readComposer!(bare).text, "first line\n> quoted\n\nlast\n");
  assert.equal(aiderAdapter.classifyScreen("Tokens: 1 sent, 1 received.\n\n" + bare).hasUnsentDraft, true);
  assert.deepEqual(aiderAdapter.classifyScreen("> sample quote, second paragraph\n\nTokens: 1 sent, 1 received.\n\n>"), { state: "ready", hasUnsentDraft: false });
});
