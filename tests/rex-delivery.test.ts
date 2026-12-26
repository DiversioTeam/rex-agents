import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { buildPeerRequestEnvelope } from "../src/core/ask.js";
import { confirmPaste } from "../src/core/paste.js";
import { CliRexClient } from "../src/rex/client.js";

const blockId = "block:target";
const sessionId = "session:target";
const prompt = 'First "paragraph" — café 🐈\n\nSecond paragraph: \'quoted\' \\ end';

function stubRex(t: TestContext, fault = "", input = prompt) {
  const dir = mkdtempSync(join(tmpdir(), "rex-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binaryPath = join(dir, "rex");
  const log = join(dir, "calls.jsonl");
  writeFileSync(binaryPath, readFileSync("tests/fixtures/rex.cjs"), { mode: 0o755 });
  const env = {
    ...process.env, LOG: log, FAULT: fault, REX_AGENTS_STATE_DIR: dir, REX_BLOCK: "block:caller",
    REX_CLI_PATH: binaryPath, AGY_CLI_PATH: binaryPath, REX_AGENTS_DEPTH: "0",
  };
  return {
    client: new CliRexClient({ binaryPath, env }),
    cli: (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli.js", ...args], {
      input, encoding: "utf8", env, timeout: 15000,
    }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").map(
      (line) => JSON.parse(line) as { args: string[]; input: string },
    ),
  };
}

test("Rex 1.0.1 receives a single multiline paste over stdin before Enter", async (t) => {
  const { client, calls } = stubRex(t);
  const capture = () => client.captureBlock(blockId);
  await client.submitText(blockId, prompt, {
    sessionId,
    confirmPaste: () => confirmPaste({ harness: "agy", text: prompt, before: "> ", capture, recheck: capture }),
  });
  const sent = calls();
  assert.deepEqual(sent[0]?.args, ["api", "call", "block.event", "-"]);
  assert.deepEqual(JSON.parse(sent[0]!.input), {
    session_id: sessionId,
    block_id: blockId,
    event: { type: "paste", payload: { text: prompt } },
  });
  assert.deepEqual(sent.at(-1), { args: ["send-key", "-s", sessionId, "-b", blockId, "enter"], input: "" });
});

test("PASTE-2 checks the count on collapsed and scrolled harness editors", async () => {
  const text = "🐈".repeat(5000) + "\n".repeat(12) + "--- END PEER QUESTION | request_id=fa01 ---";
  const chars = [...text].length;
  for (const [harness, editor] of [
    ["agy", "> [Pasted text #1 +13 lines]"],
    ["agy", `> [Pasted text #1 ${chars} chars]`],
    ["claude", "❯ [Pasted text #2 +12 lines]"],
    ["codex", `› [Pasted Content ${chars} chars]`],
    ["pi", "[paste #1 +13 lines]"],
    ["codex", "› 🐈🐈   ↑" + "\n".repeat(12) + "  --- END PEER QUESTION | request_id=fa01 ---"],
    ["agy", "> ↑ 12 more lines\n  --- END PEER QUESTION | request_id=fa01 ---"],
  ] as const) {
    const screen = () => `─────────\n${editor}\n─────────\nfooter`;
    await confirmPaste({ harness, text, before: "", capture: screen, recheck: screen, timeoutMs: 1 });
  }
});

test("PASTE-1 routes a long Unicode prompt and all checks over the same --host", async (t) => {
  const { client, calls } = stubRex(t, "slow");
  const remote = client.forServer("test-host");
  const text = prompt.repeat(3000);
  const capture = () => remote.captureBlock(blockId, { maxChars: text.length + 100 });
  await remote.submitText(blockId, text, {
    sessionId,
    confirmPaste: () => confirmPaste({ harness: "agy", text, before: "> ", capture, recheck: capture }),
  });
  const sent = calls();
  assert.deepEqual(sent.map((c) => c.args.slice(0, 3)), ["api", "capture", "capture", "capture", "send-key"]
    .map((cmd) => ["--server", "test-host", cmd]));
  assert.equal(JSON.parse(sent[0]!.input).event.payload.text, text);
  assert.ok(sent.every((c) => !c.args.join(" ").includes("paragraph")));
  assert.ok(sent.slice(1).every((c) => c.input === ""));
});

test("PASTE-2 rejects stale, partial, edited and mismatched drafts", async () => {
  for (const editor of ["unrelated", "[Pasted text #1 +9 lines]", "draft " + prompt, prompt + " edit", prompt.slice(0, 10)]) {
    const capture = () => "❯ " + editor;
    await assert.rejects(confirmPaste({
      harness: "claude", text: prompt, before: "❯ ", capture, recheck: capture, timeoutMs: 0,
    }), /Could not verify/);
  }
  const check = { harness: "claude", text: prompt, before: "❯ ", capture: () => "❯ " + prompt, timeoutMs: 0 };
  await assert.rejects(confirmPaste({ ...check, before: check.capture(), recheck: check.capture }), /Could not verify/);
  await assert.rejects(confirmPaste({ ...check, recheck: () => "❯ other draft" }), /Composer changed/);
});

for (const fault of ["draft", "raw", "paste", "dialog", "enter"]) {
  test(`PASTE-3 fails without replay on ${fault} and persists the failure`, (t) => {
    const { cli, calls } = stubRex(t, fault);
    const res = cli("ask", blockId, "-", "--no-wait", "--json");
    const outcome = JSON.parse(res.stdout);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(outcome.status, "failed", outcome.error);
    const sent = calls();
    assert.equal(sent.filter((c) => c.args[0] === "api").length, ["draft", "raw"].includes(fault) ? 0 : 1);
    assert.equal(sent.filter((c) => c.args[0] === "send-key").length, fault === "enter" ? 1 : 0);
    if (fault === "enter" || fault === "dialog") assert.match(outcome.error, /Paste succeeded.*Enter.*draft/);
    for (const verb of ["wait", "result"]) {
      const stored = JSON.parse(cli(verb, outcome.requestId, "--json").stdout);
      assert.equal(stored.status, "failed");
      assert.equal(stored.error, outcome.error);
    }
    assert.equal(calls().length, sent.length);
  });
}

test("PASTE-3 spawn with an initial prompt reports partial delivery", (t) => {
  const { cli } = stubRex(t, "enter");
  const res = cli("spawn", "agy", "-", "--read-only");
  assert.match(res.stderr + res.stdout, /Paste succeeded.*Enter failed.*draft/);
  assert.equal(res.status, 1);
});

test("PASTE-4 doctor probes the selected server without typing", (t) => {
  for (const fault of ["", "unsupported", "no-key"]) {
    const { cli, calls } = stubRex(t, fault);
    const res = cli("doctor", "--host", "test-host", "--json");
    const rep = JSON.parse(res.stdout);
    assert.equal(res.status, fault ? 1 : 0);
    assert.equal(rep.ok, !fault);
    assert.equal(rep.rex.serverConnected, true);
    assert.equal(rep.rex.deliverySupported, !fault);
    if (fault) assert.match(rep.rex.error, /block.event paste.*send-key/);
    for (const { args, input } of calls()) {
      if (args[0] !== "skill") assert.deepEqual(args.slice(0, 2), ["--server", "test-host"]);
      assert.equal(input, "");
      if (args.includes("call") || args.includes("send-key")) assert.ok(args.includes("--help"));
    }
  }
});

test("PASTE-2 quoted dialog text in the verified composer is ordinary input", (t) => {
  const { cli } = stubRex(t, "", 'Explain the label "Allow this action?"');
  const res = cli("ask", blockId, "-", "--no-wait", "--json");
  const outcome = JSON.parse(res.stdout);
  assert.equal(outcome.status, "delivered", outcome.error);
});

test("PASTE-2 a quoted approval in a prior question does not block a follow-up", async () => {
  const { agyAdapter } = await import("../src/adapters/agy.js");
  const history = [
    "--- PEER QUESTION ---",
    'Describe "Allow this action?"',
    "--- END PEER QUESTION | request_id=0123456789abcdef0123456789abcdef ---",
    "Done",
  ].join("\n");
  const editor = "\n──────────\n> \n──────────";
  assert.equal(agyAdapter.classifyScreen(history + editor).state, "ready");
  assert.equal(agyAdapter.classifyScreen(history + "\nAllow this action?" + editor).state, "dialog_blocked");
  assert.equal(agyAdapter.classifyScreen(history + editor.replace("> ", "> draft")).hasUnsentDraft, true);
});

test("PASTE-2 refuses changed literals, indentation and paragraph boundaries", async () => {
  const text = 'Review "a b"\n\nif ready:\n    run()';
  for (const edited of [text.replace("a b", "ab"), text.replace("    ", "  "), text.replace("\n\n", "\n")]) {
    const capture = () => "› " + edited;
    await assert.rejects(confirmPaste({
      harness: "codex", text, before: "› ", capture, recheck: capture, timeoutMs: 0,
    }), /Could not verify/);
  }
});

test("PASTE-2 preserves indentation after removing the editor gutter and joining a wrap", async () => {
  const text = "Check this literal\n\n    print('a b')";
  const screen = "────────────\n› Check this\n  literal\n\n      print('a b')\n────────────";
  for (const actual of [screen, screen.replace("a b", "ab"), screen.replace("      print", "    print")]) {
    const capture = () => actual;
    const result = confirmPaste({ harness: "codex", text, before: "› ", capture, recheck: capture, timeoutMs: 0 });
    if (actual === screen) await result;
    else await assert.rejects(result, /Could not verify/);
  }
});

test("PASTE-2 literal arrows in a truncated question do not prove scrolling", async () => {
  const tail = "Check ↑/↓ Navigate\n--- END PEER QUESTION | request_id=fa01 ---";
  for (const harness of ["agy", "codex"]) {
    const capture = () => (harness === "agy" ? "> " : "› ") + tail.replace("\n", "\n  ");
    await assert.rejects(confirmPaste({
      harness, text: "Missing\n" + tail, before: "", capture, recheck: capture, timeoutMs: 0,
    }), /Could not verify/);
  }
});

test("PASTE-2 Markdown quotations and dividers are part of the paste", async () => {
  const text = "First paragraph\n──────────\n> blockquote\nLast paragraph";
  for (const [harness, prefix] of [["codex", "› "], ["agy", "> "], ["claude", "❯ "], ["pi", ""]] as const) {
    // Claude Code draws every row after the first two columns in, under the text of the first.
    const drawn = harness === "claude" ? text.replace(/\n/g, "\n  ") : text;
    const capture = () => "────────────────\n" + prefix + drawn + "\n────────────────\nfooter";
    await confirmPaste({ harness, text, before: "", capture, recheck: capture, timeoutMs: 0 });
  }
  const capture = () => "› " + text;
  await confirmPaste({ harness: "codex", text, before: "", capture, recheck: capture, timeoutMs: 0 });
});

test("PASTE-1 ask verifies a long expanded editor before Enter", (t) => {
  const text = "A long uncollapsed line. ".repeat(600) + "\n\nEnd";
  const { cli, calls } = stubRex(t, "", text);
  const result = JSON.parse(cli("ask", blockId, "-", "--no-wait", "--json").stdout);
  assert.equal(result.status, "delivered", result.error);
  assert.equal(calls().filter((c) => c.args[0] === "send-key").length, 1);
});

test("PASTE-2 normalize CRLF and CR before sending and measuring a paste", (t) => {
  const { cli, calls } = stubRex(t, "", "First\r\n\r\nSecond\rThird");
  const result = JSON.parse(cli("ask", blockId, "-", "--no-wait", "--json").stdout);
  const input = calls().find((c) => c.args[0] === "api")!.input;
  assert.ok(JSON.parse(input).event.payload.text.includes("First\n\nSecond\nThird"));
  assert.equal(result.status, "delivered", result.error);
});

test("PASTE-2 expanded editors preserve whitespace through soft wraps", async () => {
  const text = 'An ordinary long line with "a b".\n\nDone';
  for (const harness of ["pi", "claude", "opencode", "aider", "custom"]) {
    const prefix = harness === "claude" ? "❯ " : harness === "aider" ? "ask> " : "";
    const wrapped = text.replace("long line", "long\nline");
    const screen = prefix + (harness === "claude" ? wrapped.split("\n").map((row, i) => (i && row ? "  " + row : row)).join("\n") : wrapped);
    const capture = () => screen;
    await confirmPaste({ harness, text, before: "", capture, recheck: capture, timeoutMs: 0 });
    const changed = () => screen.replace("a b", "ab");
    await assert.rejects(confirmPaste({
      harness, text, before: "", capture: changed, recheck: changed, timeoutMs: 0,
    }), /Could not verify/);
  }
});

test("PASTE-2 Pi exposes the scroll count in the top border of a short question", async () => {
  const { piAdapter } = await import("../src/adapters/pi.js");
  const suffix = "at the end of a line.\n\nQuestion\n--- END PEER QUESTION | request_id=ab12 ---";
  const text = "Some text " + suffix;
  const screen = "─────────────── ↑ 10 more ────────────────\n" +
    suffix.replace("of a", "of\na") + "\n──────────────────────────────────────────\nfooter";
  const capture = () => screen;
  await confirmPaste({ harness: "pi", text, before: "", capture, recheck: capture, timeoutMs: 0 });
  assert.ok(piAdapter.classifyScreen(screen).hasUnsentDraft);
  const noScroll = () => screen.replace(" ↑ 10 more ", "───────────");
  await assert.rejects(confirmPaste({
    harness: "pi", text, before: "", capture: noScroll, recheck: noScroll, timeoutMs: 0,
  }), /Could not verify/);
});

test("PASTE-11 a line longer than a row of Claude Code's box is read whole, also when rows of it stand above the box", async () => {
  const { claudeAdapter } = await import("../src/adapters/claude.js");
  const text = "Remind me where we were: in payments-api, I asked to see the retry loop in src/charge.js (lines 8-12), then ran " +
    "the tests: 1 passes, 1 fails ('a retry after a 504 does not charge the card twice', test/charge.test.js:30, got 2 expected 1). " +
    "Likely cause: src/charge.js:9 makes a new key on every attempt (not yet checked against docs/provider-notes.md). No files changed. Then wait for me.";
  const check = (screen: string) => confirmPaste({ harness: "claude", text, before: "❯ ", capture: () => screen, recheck: () => screen, timeoutMs: 0 });

  // In a wide pane the whole line is in the box: the first row after the prompt, the others two columns in.
  const rows: string[] = [""];
  for (const word of text.split(" ")) {
    if (rows.at(-1) && (rows.at(-1) + " " + word).length > 76) rows.push(word);
    else rows[rows.length - 1] += (rows.at(-1) ? " " : "") + word;
  }
  const wide = "─".repeat(80);
  const whole = ["● Moving this conversation.", "", wide, "❯ " + rows[0], ...rows.slice(1).map((row) => "  " + row), wide, "  ⏸ manual mode on"].join("\n");
  await check(whole);
  assert.notEqual(whole.replace("provider-notes", "provider-note"), whole);
  await assert.rejects(check(whole.replace("provider-notes", "provider-note")), /Could not verify/);
  // The rows after the first are two columns in. Rows at the left edge are not this box.
  await assert.rejects(check(whole.replace(/\n  (?=\S)/g, "\n")), /Could not verify/);

  // As Claude Code drew it in a pane 46 columns wide: five rows in the box, five above it.
  const rule = "─".repeat(46);
  const top = (above: number) => `─── ↑ ${above} more `.padEnd(46, "─");
  const box = (above: number, shown: string[]) => ["● Moving this conversation.", "", top(above), ...shown, rule, "  ⏸ manual mode on"].join("\n");
  const shown = ["  test/charge.test.js:30, got 2 expected 1).", "  Likely cause: src/charge.js:9 makes a new", "  key on every attempt (not yet checked",
    "  against docs/provider-notes.md). No files", "  changed. Then wait for me."];
  await check(box(5, shown));
  assert.deepEqual(claudeAdapter.classifyScreen(box(5, shown)), { state: "ready", hasUnsentDraft: true });
  // Another word in a row that is shown.
  await assert.rejects(check(box(5, shown.map((row) => row.replace("No files", "Two files")))), /Could not verify/);
  // One row more above than the start of this text fills: something else stands there before it.
  await assert.rejects(check(box(6, shown)), /Could not verify/);
  await assert.rejects(check(box(11, shown)), /Could not verify/);
  // Fewer than it needs: not this text.
  await assert.rejects(check(box(4, shown)), /Could not verify/);
  // Only its last words in the box prove nothing about the rest.
  await assert.rejects(check(box(9, shown.slice(-1))), /Could not verify/);

  // A second text as Claude Code drew it whole in a pane 46 columns wide: a row that would fill the rule's 44
  // does not fit, a word longer than a row starts where it stands and is cut at 42, two spaces inside a row
  // stay, and a wide character takes two columns.
  const { claudeRows } = await import("../src/core/paste.js");
  const second = "1234567890 1234567890 1234567890 1234567890X next " + "W".repeat(50) + " two  spaces here and then some more words to fill "
    + "abcdefghij abcdefghij abcdefghij abcdefghijk exactly43 then 1234567890 1234567890 1234567890 12345678901 x "
    + "1234567890 1234567890 1234567890 1234567890X  doubled after a full row, ending in a wide one: 日本語のテキスト and done.";
  const real = ["1234567890 1234567890 1234567890", "1234567890X next " + "W".repeat(25), "W".repeat(25) + " two  spaces here", "and then some more words to fill",
    "abcdefghij abcdefghij abcdefghij", "abcdefghijk exactly43 then 1234567890", "1234567890 1234567890 12345678901 x", "1234567890 1234567890 1234567890",
    "1234567890X  doubled after a full row,", "ending in a wide one: 日本語のテキスト and", "done."];
  assert.deepEqual(claudeRows(second, 42), real);
  const later = (above: number, from: number) => confirmPaste({
    harness: "claude", text: second, before: "❯ ", timeoutMs: 0,
    capture: () => box(above, real.slice(from).map((row) => "  " + row)), recheck: () => box(above, real.slice(from).map((row) => "  " + row)),
  });
  await later(6, 6);
  await assert.rejects(later(7, 6), /Could not verify/);
  await assert.rejects(later(5, 6), /Could not verify/);
  // What was not measured is not guessed. Two spaces where a row ends, also before a word longer than a row;
  // a wrap at the start of a row; a long word that begins a line, or needs more than the rest of its row and
  // one more; a character wider than the box.
  for (const unsure of [
    "1234567890 1234567890 1234567890 123456789  and more", "1234567890 1234567890 1234567890 123456789  " + "W".repeat(50),
    " " + "x".repeat(42), " " + "W".repeat(84), "W".repeat(50), "foo " + "W".repeat(81) + " hello",
  ]) assert.equal(claudeRows(unsure, 42), undefined, unsure);
  assert.equal(claudeRows("日", 1), undefined);
  // Characters whose width is not sure: a picture, a mark that joins the letter before it (also inside the
  // range of wide letters), a hyphen that is only shown at a break, a control character, a wide square.
  for (const unsure of ["a picture \u{1f600} in it", "か\u3099", "e\u0301", "a\u00adb", "a\u0085b", "a\u200db", "\u25fd", "\u303f"]) assert.equal(claudeRows(unsure, 42), undefined, JSON.stringify(unsure));

  // A rule like the box's, quoted further up in the output, is not the box: the box under it is empty.
  const quoted = ["  const top = (above) => ...", top(5), "  and so on", "", rule, "❯ ", rule, "  ⏸ manual mode on"].join("\n");
  assert.deepEqual(claudeAdapter.classifyScreen(quoted), { state: "ready", hasUnsentDraft: false });
  await assert.rejects(confirmPaste({ harness: "claude", text, before: "❯ ", capture: () => quoted, recheck: () => quoted, timeoutMs: 0 }), /Could not verify/);
  // What stands outside a scrolled box still says that a draft is there.
  const { readComposer } = await import("../src/core/paste.js");
  assert.deepEqual(claudeAdapter.classifyScreen(readComposer(box(5, shown), "claude").outside), { state: "ready", hasUnsentDraft: true });
});

test("PASTE-2 Pi counts characters on single-line paste badges", async () => {
  const text = "α🐈 ".repeat(430);
  const capture = () => "────────────────\n[paste #1 1720 chars]\n────────────────";
  await confirmPaste({ harness: "pi", text, before: "", capture, recheck: capture, timeoutMs: 0 });
  await assert.rejects(confirmPaste({
    harness: "pi", text: text + "x", before: "", capture, recheck: capture, timeoutMs: 0,
  }), /Could not verify/);
});

test("Native session batch names its session outside the script and falls back on older Rex", t => {
  const { client, calls } = stubRex(t, "batch");
  const batch = client.discoverSession(sessionId)!;
  assert.equal(batch.view.session_id, sessionId);
  assert.deepEqual(batch.terminals.get(blockId)?.status, []);
  assert.deepEqual(batch.terminals.get(blockId)?.resume, []);
  assert.deepEqual(batch.terminals.get(blockId)?.process.ancestors, []);
  const [call] = calls();
  assert.equal(call!.args[0], "do");
  // Rex must be told the session by name. The script never contains it.
  assert.equal(call!.args[call!.args.indexOf("-s") + 1], sessionId);
  assert.ok(!call!.args[call!.args.indexOf("-e") + 1]!.includes(sessionId));
  assert.deepEqual(JSON.parse(call!.input), { session_id: sessionId });
  assert.equal(stubRex(t).client.discoverSession(sessionId), undefined);
});

test("Status watcher filters unrelated events, handles split lines and closes", async t => {
  const { client } = stubRex(t, "stream");
  const watch = client.watchStatus(sessionId, blockId);
  t.after(() => watch.close());
  const start = Date.now();
  await watch.wait(4000);
  assert.ok(Date.now() - start >= 75 && Date.now() - start < 3900);
  watch.close();
  await watch.wait(100);
});

test("Only complete, distinct lines can frame a local screen answer", async () => {
  const { extractFramedReply } = await import("../src/core/ask.js");
  const id = "a".repeat(32);
  const first = "BEGIN-" + id;
  const last = "END-" + id;
  assert.equal(extractFramedReply("• " + first + "\n  answer\n  " + last, id), "answer");
  for (const raw of [first, last, first + " then " + last, first + "\n" + last,
    first + "\npartial\n" + last + " continued", first + "\nanswer\n" + last + "\n" + first]) {
    assert.equal(extractFramedReply(raw, id), null);
  }
});

test("Codex wide layout accepts only a complete chip above the model footer", async () => {
  const text = "hello".repeat(220);
  const screen = "────────\n› old\n────────\n› [Pasted Content 1100 chars]\n\n  GPT-6.3-Astra high · ~\n   ⚠ warnings";
  const capture = () => screen;
  const opts = { harness: "codex", text, before: "› Ask Codex to do anything\n\n  GPT-6.3-Astra high · ~\n   ⚠ warnings", capture, recheck: capture, timeoutMs: 0 };
  await confirmPaste(opts);
  for (const edit of [screen.replace("1100", "1099"), screen.replace("chars]", "chars] edit"), screen + "\n› "]) {
    await assert.rejects(confirmPaste({ ...opts, capture: () => edit }), /verify/);
  }
});

test("PASTE-7 a non-GPT Codex footer must follow a complete chip in the current editor", async () => {
  const text = "hello".repeat(220);
  const screen = "› [Pasted Content 1100 chars]\n\n  o3 default · ~";
  const opts = { harness: "codex", text, before: "› Ask Codex to do anything\n\n  o3 default · ~", capture: () => screen, recheck: () => screen, timeoutMs: 0 };
  await confirmPaste(opts);
  for (const next of [screen + "\n› ", screen + "\nother", screen.replace("1100", "2000"),
    screen.replace("\n\n", "\n"), screen.replace("chars]", "chars] more"), screen.replace("o3", "!bad")]) {
    await assert.rejects(confirmPaste({ ...opts, capture: () => next, recheck: () => next }), /verify/);
  }
  await assert.rejects(confirmPaste({ ...opts, recheck: () => screen + "\n› draft" }), /changed/);
});

test("PASTE-CODEX-FRESH a Codex session nothing was said in has no rules, drifting dots, and the model's line under its box", async () => {
  // As it stood on a real screen: dots drift through the cells the box leaves empty.
  const screen = (typed: string) => ["  >_ OpenAI Codex (v0.179.0)", "     ~/work/demo", "", "⠁             ⠄             ⠈     ⢀", `› ${typed}⡀        ⠈ ⠂    ⠁`, "       ⢀         ⠄  ⠠     ⠄",
    "  gpt-demo high · ~/work/demo", "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view"].join("\n");
  const text = "Go on with the webhook tests.";
  const opts = { harness: "codex", text, before: screen("Ask Codex to do anything"), capture: () => screen(text), recheck: () => screen(text), timeoutMs: 0 };
  await confirmPaste(opts);
  // A word more or less in the box is still seen.
  for (const other of [`${text} And delete the old ones.`, "Go on with the webhook", `x ${text}`]) {
    await assert.rejects(confirmPaste({ ...opts, capture: () => screen(other), recheck: () => screen(other) }), /verify/);
  }
  // The model's line stands apart from the box by an empty row. Directly under the text it would be a row of the box.
  const close = screen(text).split("\n").filter((line) => !line.includes("⢀         ⠄")).join("\n");
  await assert.rejects(confirmPaste({ ...opts, capture: () => close, recheck: () => close }), /verify/);
});

test("PASTE-CODEX-EDGE a row that fills Codex's box to its edge is followed by an empty one nobody typed, and the mark of more above can touch the text", async () => {
  const rule = "─".repeat(80);
  const full = `${"a".repeat(38)} ${"b".repeat(39)}`;
  assert.equal(full.length, 78);
  const end = "--- END PEER QUESTION | request_id=0d8f915af89cb3352bf719a5573adfdd ---";
  const text = `Earlier lines that scrolled away.\n${full}\n\n--- PEER QUESTION ---\nRemember the word.\n${end}`;
  const tail = [`  ${full}`, "", "", "  --- PEER QUESTION ---", "  Remember the word.", `  ${end}`, rule];
  const whole = [rule, "› Earlier lines that scrolled away.", ...tail].join("\n");
  const base = { harness: "codex", text, before: `${rule}\n› \n${rule}`, timeoutMs: 0 };
  await confirmPaste({ ...base, capture: () => whole, recheck: () => whole });
  // Scrolled: the first row in view is the full one, and the mark stands in the last column, right after it.
  const scrolled = [rule, `› ${full.slice(0, 77)}↑`, ...tail.slice(1)].join("\n");
  const cut = text.replace(full, full.slice(0, 77));
  await confirmPaste({ ...base, text: cut, capture: () => scrolled, recheck: () => scrolled });
  // An empty row after a row that does not reach the edge is one somebody put there.
  const short = whole.replace(`  ${full}\n\n\n`, `  ${full}\n\n\n\n`);
  await assert.rejects(confirmPaste({ ...base, capture: () => short, recheck: () => short }), /verify/);
  const narrow = [rule, "› Earlier lines that scrolled away.", "", "  Remember the word.", `  ${end}`, rule].join("\n");
  await assert.rejects(confirmPaste({ ...base, text: `Earlier lines that scrolled away. Remember the word.\n${end}`, capture: () => narrow, recheck: () => narrow }), /verify/);
});

test("PASTE-8 every question to Codex is long enough to be folded, and only its own", () => {
  const build = (targetHarness: string, prompt: string, requestId = "0".repeat(32)) => buildPeerRequestEnvelope({ requestId, callerHarness: "claude", callerBlockId: null, targetHarness,
    isRemoteServer: true, depth: 0, maxDepth: 1, chain: [], readOnly: true, subagentPolicy: "allow", calleeSubagentHint: "", prompt });
  // A tab, spaces at the end of a line and wide characters can't be checked on the screen, but in a folded paste they can.
  for (const prompt of ["17*23?", "a\tb  \n\n界🐈 end", "x".repeat(400), "x".repeat(5000)]) {
    const text = build("codex", prompt);
    assert.ok([...text].length > 1000, String([...text].length));
    assert.ok(text.includes(`--- PEER QUESTION ---\n${prompt}\n--- END PEER QUESTION`), "the question itself is as it was asked");
    assert.ok(text.indexOf("LENGTH NOTE") < text.indexOf("--- PEER QUESTION ---"));
    assert.ok(!build("claude", prompt).includes("LENGTH NOTE"));
  }
  assert.ok([...build("codex", "17*23?")].length < 1700);
  const lengths = new Set(Array.from({ length: 50 }, (_, i) => build("codex", "17*23?", (i * 7919 + 1).toString(16).padStart(6, "0").padEnd(32, "0")).length));
  assert.ok(lengths.size > 40, "the length tells requests apart");
  assert.ok(!build("codex", "x".repeat(5000)).includes("LENGTH NOTE"));
});

test("PASTE-9 below a folded paste in wide Codex only the status lines from before may stand", async () => {
  const text = "hello".repeat(220);
  // Codex 0.180 with a status line of two rows. Dots move around the empty editor.
  const status = "  GPT-6.3 Astra low · Context 100% left · ~/project · 1M window ·\n  0 in · 0 out · 01a2b052";
  const before = `  do this · now\n\n› Ask Codex to do anything   ⠈\n        ⠐             ⢀      ⠄   ⠈\n${status}\n  ← for agents · ? for shortcuts     ⚠ 3 warnings · f2 to view`;
  const after = `${status}\n                                     ⚠ 3 warnings · f2 to view`;
  const chip = "› [Pasted Content 1100 chars]";
  const check = (first: string, last = first, from = before) => confirmPaste({ harness: "codex", text, before: from, capture: () => first, recheck: () => last, timeoutMs: 0 });
  await check(`${chip}\n\n${after}`);
  await check(`${chip}\n\n${status}\n  ← for agents · ? for shortcuts     ⚠ 3 warnings · f2 to view`);
  await check(chip);
  for (const screen of [`${chip}\n\n  do this · now`, `${chip}\n\n  do this · now\n\n${after}`, `${chip}\n\n${status}\n\n${after}`, `${chip}\n  more\n\n${after}`,
    `${chip} more\n\n${after}`, `› more\n  [Pasted Content 1100 chars]\n\n${after}`, `› more [Pasted Content 1100 chars]\n\n${after}`, `${chip.replace("1100", "1101")}\n\n${after}`,
    `${chip}\n\n${after.replace("low", "high")}`, `${chip}\n\n${after}\n› `, `› ${text.slice(0, 60)}\n\n${after}`]) {
    await assert.rejects(check(screen), /verify/, screen);
    await assert.rejects(check(`${chip}\n\n${after}`, screen), /changed/, screen);
  }
  await assert.rejects(check(`${chip}\n\n  do this · now`, undefined, "› "), /verify/, "nothing is known about the status lines");
  await assert.rejects(check(`${chip}\n\n  do this now`, undefined, "›\n\n  do this now"), /verify/, "a draft that starts with an empty line");
  // Only the shortcuts may be gone from the last row. One that also lost its warning count, or a row that never
  // had shortcuts and lost its first words, is not the row from before.
  const less = `${status}\n${" ".repeat(52)}f2 to view`;
  assert.equal(less.split("\n").at(-1)!.length, after.split("\n").at(-1)!.length);
  await assert.rejects(check(`${chip}\n\n${less}`), /verify/);
  await assert.rejects(check(`${chip}\n\n${after}`, `${chip}\n\n${less}`), /changed/);
  const noShortcuts = `› Ask Codex to do anything\n\n${status}`;
  await check(`${chip}\n\n${status}`, undefined, noShortcuts);
  await assert.rejects(check(`${chip}\n\n${status.replace("  0 in · ", " ".repeat(9))}`, undefined, noShortcuts), /verify/);
  // Without warnings the whole row of shortcuts goes away.
  const plain = "› Ask Codex to do anything\n\n  o3 default · ~\n  ← for agents · ? for shortcuts";
  await check(`${chip}\n\n  o3 default · ~`, undefined, plain);
  await check(`${chip}\n\n  o3 default · ~`, undefined, plain.replace(" · ? for shortcuts", ""));
  await assert.rejects(check(`${chip}\n\n  ← for agents · ? for shortcuts`, undefined, plain), /verify/);
  await assert.rejects(check(`${chip}\n\n  o3 default · ~`, undefined, before), /verify/);
});

test("PASTE-10 the dots Codex 0.180 moves around its empty editor hide neither the prompt nor a draft", () => {
  const codex = new AdapterRegistry(undefined, { loadUserDeclarative: false }).get("codex")!;
  const screen = (line: string) => `  Local  ⌃x b cycle\n\n    ⠈              ⠁ ⢀\n${line}\n      ⠠       ⠂  ⡀\n  GPT-6.3 Astra low · ~/project\n  ← for agents`;
  for (const line of ["›⠁Ask Codex to do anything⡀      ⠁", "› Ask Codex to do anything", "› Ask Codex to do anything   ⠈", "›⠁⠄Ask Codex to do anything"]) {
    assert.deepEqual(codex.classifyScreen(screen(line)), { state: "ready", hasUnsentDraft: false }, line);
  }
  assert.equal(codex.classifyScreen("  [Image #1]\n\n› Ask Codex to do anything\n\n  o3 default · ~").hasUnsentDraft, true, "a recalled image would be sent too");
  assert.equal(codex.classifyScreen("• See this.\n  [Image #1] shows it.\n\n› Ask Codex to do anything").hasUnsentDraft, false, "an answer about an image");
  // Braille can also be what a person writes.
  for (const line of ["› fix the bug", "›⠁fix the bug", "› ⠓⠑⠇⠇⠕", "› Ask ⠓⠑⠇⠇⠕"]) assert.equal(codex.classifyScreen(screen(line)).hasUnsentDraft, true, line);
});
