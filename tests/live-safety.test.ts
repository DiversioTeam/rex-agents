import "./support/own-home.js";
import { cleanupLiveSession, closeTestLeases, testBlockIds, newAnswer } from "./live-cleanup.js";
import assert from "node:assert/strict";
import test from "node:test";
import { confirmPaste, readComposer } from "../src/core/paste.js";
import { piAdapter } from "../src/adapters/pi.js";

test("LIVE-1 Pi detects a tall scrolled draft and ignores narrower decorations", () => {
  const line = "─".repeat(40);
  const top = "─".repeat(15) + " ↑ 6 more " + "─".repeat(15);
  const body = "word word word\n".repeat(20) + "── ↑ 2 more ──\nend";
  const screen = [top, body, line, "footer"].join("\n");
  assert.equal(piAdapter.classifyScreen(screen).hasUnsentDraft, true);
  assert.equal(readComposer(screen, "pi").text, body);
  const short = ["Approve tool", "--- END PEER QUESTION | request_id=" + "a".repeat(32) + " ---",
    top, "draft", line, "footer"].join("\n");
  assert.equal(piAdapter.classifyScreen(short).state, "ready");
});

test("LIVE-1 refuse unverifiable trailing whitespace lost in Rex text capture", async () => {
  const text = "first line  \n \n   indented\nlast line";
  const capture = () => "──────────\nfirst line\n\n   indented\nlast line\n──────────";
  await assert.rejects(confirmPaste({ harness: "pi", text, capture, recheck: capture, before: "", timeoutMs: 0 }), /Could not verify/);
});


test("LIVE-2 clean lingering leases, preserve foreign panes and retain recovery state offline", () => {
  for (const mode of ["normal", "foreign", "offline", "close-failed", "kill-failed"]) {
    const events: string[] = [];
    const attempt = () => cleanupLiveSession({
      anchor: "own",
      blocks: () => {
        if (mode === "offline") throw new Error("offline");
        return mode === "foreign" ? ["own", "unrelated"] : ["own"];
      },
      closeOwned: () => {
        events.push("close leases");
        if (mode === "close-failed") throw new Error("close failed");
      },
      killSession: () => { if (mode === "kill-failed") throw new Error("kill failed"); events.push("kill"); },
      stopAnchor: () => events.push("stop anchor"),
      removeState: () => events.push("remove"),
    });
    if (mode === "normal") attempt();
    else assert.throws(attempt);
    assert.deepEqual(events, mode === "normal" ? ["close leases", "kill", "remove"] :
      mode === "foreign" ? ["close leases", "stop anchor", "remove"] : ["close leases", "stop anchor"]);
  }
});

test("LIVE-3 screen evidence excludes the question and old answers", () => {
  assert.equal(newAnswer("", "Join AM and BER", "AMBER"), false);
  assert.equal(newAnswer("AMBER", "AMBER", "AMBER"), false);
  assert.equal(newAnswer("waiting", "• AMBER", "AMBER"), true);
});

test("LIVE-1 post-paste rechecks ignore history above the masked editor", () => {
  const rule = "─".repeat(40);
  const top = "─".repeat(15) + " ↑ 6 more " + "─".repeat(15);
  for (const border of [top, rule]) {
    const screen = [rule, "Approve tool", "--- END PEER QUESTION | request_id=" + "a".repeat(32) + " ---",
      border, "pasted content", rule, "footer"].join("\n");
    const masked = readComposer(screen, "pi").outside;
    assert.equal(piAdapter.classifyScreen(masked).state, "ready");
    assert.equal(piAdapter.classifyScreen(masked + "\nApprove tool").state, "dialog_blocked");
  }
});

test("LIVE-1 protect Pi drafts with content scrolled below the viewport", () => {
  const bottom = "─".repeat(15) + " ↓ 4 more " + "─".repeat(15);
  const top = bottom.replace("↓", "↑");
  for (const border of [top, "─".repeat(40)]) {
    const screen = [border, "draft", bottom].join("\n");
    assert.equal(piAdapter.classifyScreen(screen).hasUnsentDraft, true);
  }
});

test("LIVE-4 an uncertain pane close or final sweep retains private state without echoing diagnostics", () => {
  assert.deepEqual(testBlockIds(() => ({ blocks: [{ block_id: "anchor" }] })), ["anchor"]);
  for (const bad of [{ error: "offline" }, { blocks: [] }, { blocks: [null] }]) {
    assert.throws(() => testBlockIds(() => bad), /Inspect the private rex-live-/);
  }
  const good = { closedBlocks: ["own"], alreadyClosedBlocks: [], skipped: [] };
  const gone = { closedBlocks: [], alreadyClosedBlocks: ["own"], skipped: [{ blockId: "own" }] };
  for (const block of ["own", undefined]) {
    for (const value of [good, gone]) closeTestLeases(() => value, block);
    for (const value of [null, { ok: false, error: "/private/pane" }, { ...good, error: "failed" },
      { ...good, skipped: [null] }, { ...good, alreadyClosedBlocks: null }, { ...good, closedBlocks: "own" },
      { ...good, skipped: [{ blockId: "other" }] }, undefined]) {
      const events: string[] = [];
      assert.throws(() => cleanupLiveSession({
        anchor: "anchor", blocks: () => ["anchor"],
        closeOwned: () => closeTestLeases(() => {
          if (value === undefined) throw new Error("/private/pane");
          return value;
        }, block),
        killSession: () => events.push("kill"), stopAnchor: () => events.push("stop"),
        removeState: () => events.push("remove"),
      }), (err: Error) => {
        assert.equal(err.name, "Error");
        assert.match(err.message, /Inspect the private rex-live-/);
        assert.doesNotMatch(err.message, /private\/pane/);
        return true;
      });
      assert.deepEqual(events, ["stop"]);
    }
  }
});
