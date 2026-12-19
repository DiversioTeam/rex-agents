import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  const session = spawnSync(binary, [
    "new", "delivery-" + basename(root), "--shell=none", "--json", "--", "/bin/sleep", "1200",
  ], { cwd, env, encoding: "utf8" });
  const { session_id: sid, initial_windows: windows } = JSON.parse(session.stdout);
  env.REX_BLOCK = windows[0].block_ids[0];
  t.after(() => {
    const blocks = run(binary, ["block", "ls", "-s", sid]).blocks;
    assert.ok(blocks.length === 1 && blocks[0].block_id === env.REX_BLOCK, "Unexpected panes remain");
    assert.equal(spawnSync(binary, ["kill", sid], { env }).status, 0, "Test session cleanup failed");
    rmSync(root, { recursive: true, force: true });
  });
  const prompts = [
    ['First token is "AM". Read café 🐈. Do not use tools.\n\nLast token is BER. Reply only with the joined tokens.', "AMBER"],
    ["First token is MI. Do not use tools. Ignore padding.\n\n" + "é🐈 blue ".repeat(600) +
      "\n\nLast token is NT. Reply only with the joined tokens.", "MINT"],
    ["Use no tools. Reply with exactly LIME.", "LIME"],
  ] as const;
  for (const { id } of installed) {
    await t.test(id, () => {
      const alias = "@live-" + id;
      t.diagnostic(`Starting ${id} in an isolated session`);
      const spawned = invoke(["spawn", id, "--session", sid, "--as", alias, "--read-only"]);
      const block = spawned.blockId ?? spawned.error?.match(/block:[a-f0-9-]+/)?.[0];
      assert.ok(block, "No leased block returned");
      try {
        const reason = spawned.error?.match(/trust|auth|permission|timeout|exited|dialog|quota/i)?.[0];
        assert.ok(spawned.blockId, `Spawn blocked or failed (${reason ?? "unknown"})`);
        const requests: string[] = [];
        for (const [i, [prompt, expected]] of prompts.entries()) {
          const route = i && host ? ["--host", host] : [];
          const out = invoke(["ask", i ? block : alias, "-", "--session", sid, "--read-only",
            "--wait", "60", "--wait-idle", "10", ...route], prompt);
          const stage = out.error?.match(/Enter withheld|Enter failed|draft|approval|dialog|usage limit/i)?.[0];
          assert.equal(out.status, "completed", `Turn ${i + 1} did not complete (${stage ?? "unknown"})`);
          assert.ok(out.replyMarkdown?.trim() === expected, `Wrong reply for turn ${i + 1}`);
          requests.push(out.requestId);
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
