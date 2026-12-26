import "./support/own-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAdapter } from "../src/adapters/agy.js";

test("PEER-1 an empty Antigravity answer cannot complete a headless request", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "empty-agy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agy");
  writeFileSync(bin, '#!/bin/sh\nprintf \'%s\n\' \'{"status":"SUCCESS","response":" ","conversation_id":"test-session"}\'\n', { mode: 0o755 });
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
    assert.equal((out.results?.[0] ?? out).sessionId, "test-session");
    assert.match((out.results?.[0] ?? out).error, /empty|no (?:usable )?reply/i);
  }
});

test("PEER-3 peek distinguishes an exact pending session from missing evidence", async (t) => {
  const { registerPaneSession } = await import("../src/rex/state.js");
  const dir = mkdtempSync(join(tmpdir(), "peek-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "rex");
  writeFileSync(bin, readFileSync("tests/fixtures/rex.cjs"), { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, REX_AGENTS_STATE_DIR: dir, REX_CLI_PATH: bin, REX_BLOCK: "block:caller",
    LOG: join(dir, "log"), FAKE_PID: String(process.pid), ANTIGRAVITY_APP_DATA_DIR: dir };
  const peek = () => JSON.parse(spawnSync(process.execPath, ["dist/src/cli.js", "peek", "block:target", "--json"], { env, encoding: "utf8" }).stdout);
  assert.match(peek().error, /unavailable/);
  registerPaneSession({ pid: process.pid, blockId: "block:target", sessionId: "11111111-1111-1111-1111-111111111111", harness: "agy", cwd: process.cwd() }, env);
  const out = peek();
  assert.equal(out.transcriptStatus, "pending_first_turn");
  assert.deepEqual(out.turns, []);
  assert.match(out.framedOutput, /No conversation yet\. Waiting for the first turn\./);
  assert.equal(out.unsentDraft, undefined);
  // Somebody has typed there and not sent it: that is said, and what was typed is not.
  env.FAULT = "draft";
  const typed = peek();
  assert.equal(typed.transcriptStatus, "pending_first_turn");
  assert.equal(typed.unsentDraft, true);
  assert.match(typed.framedOutput, /No conversation yet\. Something is typed in its editor and not sent: a question to this pane is refused until/);
  assert.doesNotMatch(JSON.stringify(typed), /keep this draft/);
});

test("PEER-4 blocked startup gives targeted cleanup and local read-only recovery", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dialog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "rex");
  writeFileSync(bin, readFileSync("tests/fixtures/rex.cjs"), { mode: 0o755 });
  const env = { ...process.env, REX_AGENTS_STATE_DIR: dir, REX_CLI_PATH: bin, AGY_CLI_PATH: bin,
    LOG: join(dir, "log"), FAULT: "trust" };
  for (const json of [true,false]) {
    const res = spawnSync(process.execPath, ["dist/src/cli.js", "spawn", "agy", "--read-only", ...(json ? ["--json"] : [])], {env,encoding:"utf8"});
    const message = json ? JSON.parse(res.stdout).error : res.stderr;
    assert.match(message, /close block:target --include-needs-human/);
    assert.match(message, /ask new:agy .*--headless .*--read-only/);
  }
});

test("PEER-5 only explicitly dangerous OpenCode headless launches on supported versions use the default", async (t) => {
  const { opencodeAdapter } = await import("../src/adapters/opencode.js");
  const dir = mkdtempSync(join(tmpdir(), "oc-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "opencode");
  const flags = (version: string, extra = {}, profile: "dangerous" | "default" = "dangerous") => {
    writeFileSync(bin, "#!/bin/sh\necho " + version + "\n", { mode: 0o755 });
    return opencodeAdapter.buildHeadlessExec!({
      permissionProfile: profile, subagentPolicy: "allow", cwd: dir, prompt: "test",
      env: { OPENCODE_CLI_PATH: bin, XDG_CONFIG_HOME: dir, ...extra },
    }).dangerousFlagsUsed;
  };
  const current = ["--dangerously-skip-permissions"];
  assert.deepEqual(flags("1.3.9"), []);
  assert.deepEqual(flags("1.4.0-rc.1"), []);
  assert.deepEqual(flags("unknown"), []);
  assert.deepEqual(flags("1.4.0"), current);
  assert.deepEqual(flags("v2.0.1"), current);
  assert.deepEqual(flags("1.4.0", { REX_AGENTS_DANGEROUS_ARGS_OPENCODE: "--custom" }), ["--custom"]);
  assert.deepEqual(flags("1.4.0", {}, "default"), []);
});

test("PEER-5 inspection and launch agree on version-specific flags", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "opencode");
  for (const [v, supported] of [["1.3.9", false], ["1.4.0", true]] as const) {
    writeFileSync(bin, "#!/bin/sh\necho " + v + "\n", {mode: 0o755});
    const env = { ...process.env, XDG_CONFIG_HOME: dir, OPENCODE_CLI_PATH: bin };
    delete (env as NodeJS.ProcessEnv).REX_AGENTS_DANGEROUS_ARGS_OPENCODE;
    const cli = (...args: string[]) => JSON.parse(spawnSync(process.execPath, ["dist/src/cli.js", ...args], {
      env, encoding: "utf8", input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_adapters", arguments: {} } }) + "\n",
    }).stdout);
    for (const data of [cli("adapters","--json"), JSON.parse(cli("mcp").result.content[0].text)]) {
      const dm = data.adapters.find((a: { id: string }) => a.id === "opencode").capabilities.dangerousMode;
      assert.equal(dm.enforced, supported);
      assert.deepEqual(dm.headlessFlags, supported ? ["--dangerously-skip-permissions"] : []);
      assert.deepEqual(dm.interactiveFlags, []);
    }
  }
});

test("PEER-6 remote trust recovery quotes the host and omits local advice", t => {
  const dir = mkdtempSync(join(tmpdir(), "remote-hint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "rex");
  writeFileSync(bin, readFileSync("tests/fixtures/rex.cjs"), { mode: 0o755 });
  const env = { ...process.env, REX_AGENTS_STATE_DIR: dir, REX_CLI_PATH: bin, REX_AGENTS_REMOTE_BIN_AGY: "/opt/bin/agy",
    LOG: join(dir, "log"), FAULT: "trust" };
  for (const json of [false, true]) {
    const res = spawnSync(process.execPath, ["dist/src/cli.js", "spawn", "agy", "--host", "team's lab",
      "--read-only", "--session", "session:target", ...(json ? ["--json"] : [])], { env, encoding: "utf8" });
    const message = json ? JSON.parse(res.stdout).error : res.stderr;
    assert.equal(res.status, 1);
    assert.ok(message.includes("close block:target --include-needs-human --host 'team'\\''s lab'"), message);
    assert.doesNotMatch(message, /--headless/);
  }
});

test("PEER-7 text failures show safe session IDs without disclosing arbitrary metadata", t => {
  const dir = mkdtempSync(join(tmpdir(), "session-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agy");
  const env = { ...process.env, AGY_CLI_PATH: bin, REX_AGENTS_STATE_DIR: dir };
  for (const session of ["session-123", "private\nline", "a".repeat(300), "sk-" + "x".repeat(30), null, 42]) {
    const payload = JSON.stringify({ status: "SUCCESS", response: "", conversation_id: session });
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`, { mode: 0o755 });
    for (const args of [["ask","new:agy"], ["fanout","--harnesses","agy"]]) {
      const res = spawnSync(process.execPath, ["dist/src/cli.js", ...args, "--headless", "hello"], { env, encoding: "utf8" });
      assert.equal(res.status, 1);
      const text = res.stdout + res.stderr;
      assert.match(text, /empty|no (?:usable )?reply/i);
      if (session === "session-123") assert.match(text, /session=session-123/);
      else assert.doesNotMatch(text, /session=|private|x{20}|a{100}/);
    }
  }
});
