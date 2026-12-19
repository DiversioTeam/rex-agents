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
