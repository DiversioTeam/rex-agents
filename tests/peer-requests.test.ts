import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agyAdapter } from "../src/adapters/agy.js";

test("PEER-1 an empty Antigravity answer cannot complete a headless request", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "empty-agy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agy");
  writeFileSync(bin, '#!/bin/sh\nprintf \'%s\\n\' \'{"status":"SUCCESS","response":" ","conversation_id":"test-session"}\'\n', { mode: 0o755 });
  const env = { ...process.env, AGY_CLI_PATH: bin, REX_AGENTS_STATE_DIR: dir };
  const plan = agyAdapter.buildHeadlessExec!({ cwd: process.cwd(), env, prompt: "check", permissionProfile: "read-only", subagentPolicy: "allow" });
  const parse = (response: unknown, code = 0) => plan.parseOutput(JSON.stringify({
    status: "SUCCESS", response, conversation_id: "test-session",
  }), "", code);
  for (const value of [undefined, null, "", "  ", "\u001b[31m\u0007", {}]) {
    const result = parse(value);
    assert.equal(result.ok, false);
    assert.match(result.error!, /empty|no (?:usable )?reply/i);
    assert.equal(result.sessionId, "test-session");
  }
  assert.equal(parse("answer").ok, true);
  assert.equal(parse("answer", 2).ok, false);
  for (const args of [["ask","new:agy"], ["fanout","--harnesses","agy"]]) {
    const res = spawnSync(process.execPath, ["dist/src/cli.js", ...args, "--headless","--json","-"], { input: "check", env, encoding: "utf8" });
    assert.equal(res.status, 1);
    const out = JSON.parse(res.stdout);
    assert.equal((out.results?.[0] ?? out).ok, false);
    assert.match((out.results?.[0] ?? out).error, /empty|no (?:usable )?reply/i);
  }
});
