import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agyAdapter } from "../src/adapters/agy.js";
import { aiderAdapter } from "../src/adapters/aider.js";
import { claudeAdapter } from "../src/adapters/claude.js";
import { codexAdapter } from "../src/adapters/codex.js";
import { createDeclarativeAdapter } from "../src/adapters/declarative.js";
import { opencodeAdapter } from "../src/adapters/opencode.js";
import { piAdapter } from "../src/adapters/pi.js";
import { compareSemverDesc, verifyAdapterConformance } from "../src/sdk.js";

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
      readyScreenSample: "pi ready\n",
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
});
