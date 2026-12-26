import "./support/own-home.js";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveRexBinary } from "../src/rex/client.js";
import { cleanupLiveSession } from "./live-cleanup.js";

function demo() {
  const root = mkdtempSync(join(tmpdir(), "rex-demo-"));
  const dir = join(root, "config", "rex-agents", "adapters");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "rex-demo.json");
  writeFileSync(file, readFileSync("examples/rex-demo.json"), { mode: 0o600 });
  const env = {
    ...process.env, XDG_CONFIG_HOME: join(root, "config"), REX_AGENTS_STATE_DIR: join(root, "state"),
    REX_DEMO_BIN: resolve("examples/rex-demo"), REX_BLOCK: "", REX_AGENTS_DEPTH: "0", REX_AGENTS_CHAIN: "",
  };
  function run(binary: string, args: string[], input = "") {
    const result = spawnSync(binary, args, { env, input, encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, result.error?.message ?? (result.stdout || result.stderr));
    return JSON.parse(result.stdout);
  }
  function cli(args: string[], input = "") {
    return run(process.execPath, [resolve("dist/src/cli.js"), ...args, "--json"], input);
  }
  return { env, root, file, run, cli, remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("The contributor example validates and exchanges a headless message offline", t => {
  const { cli, file, remove } = demo();
  t.after(remove);
  const check = cli(["adapters", "--check", file]);
  assert.ok(check.ok && check.installed && check.headless && check.composer);
  const out = cli(["ask", "new:rex-demo", "--headless", "--read-only", "-"], "first line\nhello");
  assert.equal(out.replyMarkdown, "Turn 1 | olleh");
  assert.equal(out.readOnlyEnforced, false);
});

test("The contributor example holds a two-turn conversation in an isolated Rex session", {
  skip: process.env.REX_AGENTS_LIVE_DEMO !== "1" && "set REX_AGENTS_LIVE_DEMO=1 to run",
}, async (t: TestContext) => {
  const binary = resolveRexBinary();
  const { env, root, run, cli, remove } = demo();
  const sentinel = join(root, "anchor");
  writeFileSync(sentinel, "");
  const session = run(binary, ["new", "demo-" + process.pid, "--shell=none", "--json", "--",
    "/bin/sh", "-c", 'while test -f "$1"; do sleep 1; done', "anchor", sentinel]);
  const sid = session.session_id;
  env.REX_BLOCK = session.initial_windows[0].block_ids[0];
  t.after(() => cleanupLiveSession({
    anchor: env.REX_BLOCK,
    blocks: () => run(binary, ["block", "ls", "-s", sid, "--json"]).blocks.map((b: { block_id: string }) => b.block_id),
    closeOwned: () => {
      const closed = cli(["close", "--mine", "--include-needs-human"]);
      assert.equal(closed.skipped.length, 0, "Check the test leases in " + root);
    },
    killSession: () => assert.equal(spawnSync(binary, ["kill", sid], { env }).status, 0),
    stopAnchor: () => rmSync(sentinel, { force: true }),
    removeState: remove,
  }));
  const peer = cli(["spawn", "rex-demo", "--as", "@demo", "--session", sid, "--read-only"]);
  const ask = ["-", "--session", sid, "--read-only", "--wait", "15", "--wait-idle", "5"];
  const first = cli(["ask", "@demo", ...ask], "first line\n\ncafé🐈");
  assert.equal(first.replyMarkdown, "Turn 1 | 🐈éfac");
  assert.equal(first.fidelity, "screen_advisory");
  const second = cli(["ask", peer.blockId, ...ask, "--no-wait"], "hello");
  assert.equal(second.status, "delivered");
  assert.notEqual(first.requestId, second.requestId);
  const resumed = cli(["wait", second.requestId, "--for", "15"]);
  assert.equal(resumed.replyMarkdown, "Turn 2 | olleh");
  // Six processes share one delivery queue. Drain every child before cleanup,
  // even if a sibling fails. Turn numbers may arrive in any order.
  const send = promisify(execFile);
  const workers = await Promise.allSettled(Array.from({ length: 6 }, async (_, index) => {
    const { stdout } = await send(process.execPath, [
      resolve("dist/src/cli.js"), "ask", peer.blockId, "line one\n\ncafé🐈" + index, "--session", sid,
      "--wait-idle", "90", "--wait", "20", "--read-only", "--json",
    ], { env, encoding: "utf8", timeout: 140000 });
    const result = JSON.parse(stdout);
    assert.equal(result.status, "completed");
    const expected = new RegExp("^Turn ([3-8]) [|] " + index + "🐈éfac$");
    assert.match(result.replyMarkdown, expected);
    return { id: result.requestId, turn: expected.exec(result.replyMarkdown)![1] };
  }));
  const answers = workers.map(worker => {
    if (worker.status === "rejected") throw worker.reason;
    return worker.value;
  });
  assert.equal(new Set(answers.map(a => a.id)).size, 6);
  assert.equal(new Set(answers.map(a => a.turn)).size, 6);
  assert.deepEqual(JSON.parse(readFileSync(join(env.REX_AGENTS_STATE_DIR, "wait-graph.json"), "utf8")).edges, []);
  assert.equal(cli(["result", first.requestId]).replyMarkdown, first.replyMarkdown);
});
