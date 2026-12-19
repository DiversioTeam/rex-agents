import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

function cli(args: string[], extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [resolve("dist/src/cli.js"), ...args], {
    env: { ...process.env, ...extra }, encoding: "utf8", timeout: 8000, input: "",
  });
}

test("CLI-1 help and the manual work offline before dispatching or reading stdin", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "help-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "launched");
  const binary = join(dir, "rex");
  writeFileSync(binary, '#!/bin/sh\ntouch "$MARKER"\nexit 2\n', {mode: 0o755});
  const env = { REX_CLI_PATH: binary, MARKER: marker, HOME: dir, CLAUDE_CLI_PATH: binary };
  for (const args of [["help","ask"],["ask","-h"],["ask","--help"],["fanout","--help"],["setup","--help"],["manual","ask"]]) {
    const result = cli(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Example/i);
    assert.match(result.stdout, /exit/i);
    if (args.includes("ask")) assert.match(result.stdout, /--model[\s\S]*--cwd|--cwd[\s\S]*--model/);
  }
  assert.match(cli(["--help"], env).stdout, /manual/);
  assert.match(cli(["manual"], env).stdout, /--include-needs-human/);
  for (const args of [["ask","new:claude","--modle","oops"],["ask","@peer","--model","ignored"],["fanout","--mode","bad"]]) {
    const result = cli([...args, "--json"], env);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /--modle|--model|--mode/);
  }
  assert.ok(!existsSync(marker));
});
