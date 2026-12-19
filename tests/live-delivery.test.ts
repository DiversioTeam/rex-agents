import { cleanupLiveSession, newAnswer } from "./live-cleanup.js";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { BUILTIN_ADAPTERS } from "../src/adapters/registry.js";
import { resolveRexBinary } from "../src/rex/client.js";

// Explicit opt-in only. These are real model calls in a trusted local cwd.
// No prompt, transcript, server endpoint or harness diagnostic goes to CI logs.
const cwd = process.env.REX_AGENTS_LIVE_CWD;
test("Live Rex pane delivery", { skip: !cwd && "set REX_AGENTS_LIVE_CWD to run" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rex-live-"));
  let sessionStarted = false;
  const sentinel = join(root, "anchor");
  t.after(() => {
    if (!sessionStarted) rmSync(root, { recursive: true, force: true });
  });
  const env = { ...process.env, REX_BLOCK: "", REX_AGENTS_STATE_DIR: root };
  const binary = resolveRexBinary();
  const cli = resolve("dist/src/cli.js");
  function run(bin: string, args: string[], input = "") {
    const res = spawnSync(bin, [...args, "--json"], { cwd, env, input, encoding: "utf8", timeout: 120000 });
    assert.ok(res.stdout?.trim(), `No JSON from ${args[1] ?? args[0]}`);
    return JSON.parse(res.stdout);
  }
  const invoke = (args: string[], input = "") => run(process.execPath, [cli, ...args], input);
  const doctor = invoke(["doctor"]);
  assert.ok(doctor.ok, "Rex must support pane delivery");
  const host = run(binary, ["hosts"]).home?.endpoint;
  const installed = BUILTIN_ADAPTERS.filter((ad) => ad.resolveBinary(env));
  assert.ok(installed.length, "Install a harness to run the live gate");

  // A private anchor keeps the session open between launches.
  writeFileSync(sentinel, "");
  const session = spawnSync(binary, [
    "new", "delivery-" + basename(root), "--shell=none", "--json", "--", "/bin/sh", "-c",
    'while test -f "$1"; do sleep 1; done', "anchor", sentinel,
  ], { cwd, env, encoding: "utf8" });
  const { session_id: sid, initial_windows: windows } = JSON.parse(session.stdout);
  env.REX_BLOCK = windows[0].block_ids[0];
  sessionStarted = true;
  t.after(() => cleanupLiveSession({
    anchor: env.REX_BLOCK,
    blocks: () => run(binary, ["block", "ls", "-s", sid]).blocks.map((b: { block_id: string }) => b.block_id),
    closeOwned: () => {
      // The state root and caller block are unique to this test. Retry only its
      // leases through normal CLI identity checks, including blocked startups.
      const result = invoke(["close", "--mine", "--include-needs-human"]);
      assert.ok(result.skipped.every((s: { blockId: string }) => result.alreadyClosedBlocks.includes(s.blockId)),
        "Test lease retained. Inspect the private rex-live-* state directory.");
    },
    killSession: () => assert.equal(spawnSync(binary, ["kill", sid], { env }).status, 0, "Test session cleanup failed"),
    stopAnchor: () => rmSync(sentinel, { force: true }),
    removeState: () => rmSync(root, { recursive: true, force: true }),
  }));
  const prompts = [
    ['First token is "AM". Read café 🐈. Do not use tools.\n\nLast token is BER. Reply only with the joined tokens.', "AMBER"],
    ["First token is MI. Do not use tools. Ignore padding.\n\n" + "é🐈 blue ".repeat(600) +
      "\n\nLast token is NT. Reply only with the joined tokens.", "MINT"],
    ["Use no tools. Join LI and ME and reply only with the result.", "LIME"],
  ] as const;
  for (const { id, capabilities } of installed) {
    const screenOnly = ["none", "shared_markdown"].includes(capabilities.structuredTranscript);
    await t.test(id, async () => {
      const alias = "@live-" + id;
      t.diagnostic(`Starting ${id} in an isolated session`);
      const spawned = invoke(["spawn", id, "--session", sid, "--as", alias, "--read-only"]);
      const block = spawned.blockId ?? spawned.error?.match(/block:[a-f0-9-]+/)?.[0];
      assert.ok(block, "No leased block returned");
      try {
        const reason = spawned.error?.match(/trust|auth|permission|timeout|exited|dialog|quota/i)?.[0];
        assert.ok(spawned.blockId, `Spawn blocked or failed (${reason ?? "unknown"})`);
        const requests: string[] = [];
        const capture = () => {
          const result = spawnSync(binary, ["capture", "-s", sid, "-b", block, "--trim"], { env, encoding: "utf8", timeout: 5000 });
          assert.equal(result.status, 0, "Screen evidence unavailable");
          return result.stdout;
        };
        for (const [i, [prompt, expected]] of prompts.entries()) {
          const route = i && host ? ["--host", host] : [];
          const before = screenOnly ? capture() : "";
          if (screenOnly) route.push("--no-wait");
          const out = invoke(["ask", i ? block : alias, "-", "--session", sid, "--read-only",
            "--wait", "60", "--wait-idle", "10", ...route], prompt);
          if (screenOnly) {
            assert.equal(out.status, "delivered", "No confirmed submission");
            const until = Date.now() + 60000;
            while (!newAnswer(before, capture(), expected)) {
              assert.ok(Date.now() < until, "No new answer visible on screen");
              await delay(300);
            }
            continue;
          }
          const stage = out.error?.match(/Enter withheld|Enter failed|draft|approval|dialog|usage limit/i)?.[0];
          assert.equal(out.status, "completed", `Turn ${i + 1} did not complete (${stage ?? "unknown"})`);
          assert.ok(out.replyMarkdown?.trim() === expected, `Wrong reply for turn ${i + 1}`);
          requests.push(out.requestId);
        }
        if (screenOnly) {
          t.diagnostic(`${id} verified by three new visible answers only. No per-pane transcript available.`);
          return;
        }
        const peek = invoke(["peek", block, "--session", sid, "--turns", "12"]);
        for (const [i, request] of requests.entries()) {
          const turns = peek.turns.filter((turn: { role: string; text: string }) =>
            turn.role === "user" && turn.text.includes(request));
          assert.equal(turns.length, 1, "Expected one user turn per request");
          assert.ok(turns[0].text.includes(prompts[i]![0]), "Incomplete multiline input");
        }
      } finally {
        const close = invoke(["close", block, "--include-needs-human"]);
        assert.ok(close.closedBlocks.includes(block) || close.alreadyClosedBlocks.includes(block), "Cleanup failed");
      }
    });
  }
});
