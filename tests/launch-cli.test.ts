import "./support/own-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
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

test("CLI-2 effort is independent of permissions and fanout validates before launching", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "effort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  const binary = join(dir,"agy");
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$LOG"\necho \'{"status":"SUCCESS","response":"answer"}\'\n', {mode: 0o755});
  const env = { AGY_CLI_PATH: binary, OPENCODE_CLI_PATH: binary, LOG: log };
  const opts = ["--headless","--effort","high","--json","test"];
  for (const args of [["fanout","--harnesses","agy,opencode",...opts], ["ask","new:agy",...opts,"--effort","bad"]]) {
    const res = cli(args,env);
    assert.equal(res.status, 1);
    assert.match(JSON.parse(res.stdout).error, /effort/i);
    assert.equal(existsSync(log), false);
  }
  for (const model of ["first","second"]) {
    const out = cli(["ask","new:agy","--model",model,...opts],env);
    assert.equal(out.status, 0, out.stdout);
    assert.equal(JSON.parse(out.stdout).effort, "high");
  }
  const flags = readFileSync(log,"utf8");
  assert.match(flags,/--model\nfirst\n/);
  assert.match(flags,/--model\nsecond\n/);
  assert.match(flags,/--effort\nhigh\n/);
  assert.match(flags,/--mode\nplan\n/);
  assert.doesNotMatch(flags,/dangerous/);
});

test("CLI-3 reject unsupported write scope and conflicting profiles before launch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scoped-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const cmd of [
    ["ask", "new:claude", "--headless"],
    ["ask", "new:pi", "--read-only"],
    ["ask", "new:pi", "--dangerous"],
    ["ask", "@existing"],
    ["fanout", "--harnesses", "pi,codex", "--headless"],
    ["spawn", "pi", "--host", "remote"],
  ]) {
    const res = cli([...cmd, "--write-dir", dir, "--json", "question"]);
    assert.equal(res.status, 1);
    assert.match(JSON.parse(res.stdout).error, /write-dir.*(Pi|local|launch|conflict)|cannot combine.*write-dir/i);
  }
});

test("CLI-3 only the output tool can change a direct file in the pinned directory", async (t) => {
  const { default: extension } = await import("../src/pi-extension/output.js");
  const { mkdirSync, statSync, symlinkSync, linkSync, renameSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "output-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "allowed");
  mkdirSync(root);
  const sibling = join(dir, "sibling");
  writeFileSync(sibling, "preserved");
  symlinkSync(sibling, join(root, "link"));
  linkSync(sibling, join(root, "hardlink"));
  const stat = statSync(root, { bigint: true });
  let write!: (name: string) => Promise<unknown>;
  let allowed!: (name: string) => unknown;
  extension({
    registerFlag: () => {},
    getFlag: () => JSON.stringify({ root, dev: String(stat.dev), ino: String(stat.ino) }),
    registerTool: (tool) => { write = (name) => tool.execute("call", { name, text: "result" }); },
    on: (_, check) => { allowed = (toolName) => check({ toolName }); },
  });
  for (const name of ["bash", "write", "edit", "subagent", "mcp__shell"]) assert.ok(allowed(name));
  assert.equal(allowed("write_output"), undefined);
  for (const name of ["../sibling", sibling, "link", ".env", "nested/file", "dir\\file"]) await assert.rejects(write(name));
  await write("hardlink");
  assert.equal(readFileSync(sibling, "utf8"), "preserved");
  await write("résumé.txt");
  assert.equal(readFileSync(join(root, "résumé.txt"), "utf8"), "result");
  renameSync(root, root + "-old");
  symlinkSync(dir, root);
  await assert.rejects(write("escape"));
  assert.equal(existsSync(join(dir, "escape")), false);
});

test("CLI-3 programmatic pane launches inherit the default profile before write scope validation", async () => {
  const { openPeerPaneInRex, runHeadlessPeer } = await import("../src/core/spawn.js");
  const { CliRexClient } = await import("../src/rex/client.js");
  const { AdapterRegistry } = await import("../src/adapters/registry.js");
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const rex = new CliRexClient({ binaryPath: process.execPath });
  rex.whoami = () => { throw new Error("reached connection"); };
  const opts = { harness: "pi", writeDir: process.cwd() };
  await assert.rejects(openPeerPaneInRex(rex, registry, opts), /reached connection/);
  await assert.rejects(runHeadlessPeer(registry, { ...opts, permissionProfile: "read-only", cwd: process.cwd(), prompt: "test" }), /conflicts/);
});

test("CLI-3 scoped output rejects a directory symlink with trailing separators", async (t) => {
  const { checkedWriteDir } = await import("../src/core/spawn.js");
  const { piAdapter } = await import("../src/adapters/pi.js");
  const { symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "write-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "out");
  symlinkSync(process.cwd(), link);
  for (const suffix of ["", "/", "//", "/."]) {
    assert.throws(() => checkedWriteDir(piAdapter, { permissionProfile: "default", writeDir: link + suffix }), /symlink/);
  }
});

test("CLI-3 explicit writeDir selects scoped permissions in headless SDK and fanout", async (t) => {
  const { AdapterRegistry } = await import("../src/adapters/registry.js");
  const { runHeadlessPeer } = await import("../src/core/spawn.js");
  const { fanoutPeers } = await import("../src/core/fanout.js");
  const dir = mkdtempSync(join(tmpdir(), "pi-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "pi");
  writeFileSync(bin, '#!/bin/sh\ncase "$*" in *--help*) echo "--no-mcp --no-extensions --rex-output-scope --tools --exclude-tools";; *--rex-output-scope*) echo ready;; *) exit 1;; esac\n', { mode: 0o755 });
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const opts = { writeDir: process.cwd(), prompt: "test", cwd: process.cwd(), env: { ...process.env, PI_CLI_PATH: bin } };
  const result = await runHeadlessPeer(registry, { ...opts, harness: "pi" });
  assert.equal(result.ok, true);
  assert.equal(result.writeDir, process.cwd());
  const group = await fanoutPeers(null as never, registry, { ...opts, harnesses: ["pi"], mode: "headless" });
  assert.equal(group.results[0]?.ok, true);
  assert.equal(group.writeDir, process.cwd());
});

test("CLI-4 empty prompts never launch a peer or send the permission instructions alone", t => {
  const root = mkdtempSync(join(tmpdir(), "empty-question-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "question");
  writeFileSync(file, " \r\n");
  const marker = join(root, "launched");
  const binary = join(root, "spy");
  writeFileSync(binary, '#!/bin/sh\ntouch "$MARKER"\necho "irrelevant reply"\n', { mode: 0o700 });
  for (const args of [
    ["ask", "new:aider", "--headless", "-"],
    ["ask", "@existing", "  "],
    ["spawn", "aider", "--prompt-file", file],
    ["fanout", "--headless", "--harnesses", "aider", "-"],
  ]) {
    const out = cli([...args, "--json"], { MARKER: marker, REX_CLI_PATH: binary, AIDER_CLI_PATH: binary });
    assert.equal(existsSync(marker), false, args.join(" "));
    assert.equal(out.status, 1);
    assert.match(JSON.parse(out.stdout).error, /non-empty prompt/);
  }
});

test("CLI-5 blank launch options and permission conflicts identify only the supplied flags", t => {
  const root = mkdtempSync(join(tmpdir(), "modes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "rex");
  const marker = join(root, "marker");
  writeFileSync(bin, '#!/bin/sh\ntouch "$MARKER"\nexit 1\n', { mode: 0o700 });
  const error = (...flags: string[]) => {
    const out = cli(["ask", "new:agy", "--json", "check", ...flags], { MARKER: marker, REX_CLI_PATH: bin });
    assert.equal(out.status, 1);
    assert.equal(existsSync(marker), false);
    return JSON.parse(out.stdout).error as string;
  };
  for (const flags of [["--mode="], ["--mode",""], ["--mode","  "]]) {
    assert.match(error(...flags), /--mode requires a non-empty value/);
  }
  for (const flags of [["--allow-actions","--read-only"], ["--dangerous","--read-only"],
    ["--dangerous","--allow-actions"], ["--read-only","--dangerous","--allow-actions"]]) {
    assert.deepEqual(error(...flags).match(/--[a-z-]+/g)?.sort(), flags.sort());
  }
  assert.deepEqual(error("--write-dir", root, "--read-only").match(/--[a-z-]+/g)?.sort(), ["--read-only","--write-dir"]);
});

test("CLI-6 spawn routes both advertised session flags and rejects either with a split", t => {
  const root = mkdtempSync(join(tmpdir(), "session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "rex");
  writeFileSync(bin, readFileSync("tests/fixtures/rex.cjs"), { mode: 0o700 });
  const help = cli(["spawn", "--help"]).stdout;
  assert.match(help, /--session, -s ID/);
  for (const flag of ["--session", "-s"]) {
    const env = { REX_CLI_PATH: bin, AGY_CLI_PATH: bin, REX_AGENTS_STATE_DIR: join(root, flag), LOG: join(root, flag + ".log") };
    const args = ["spawn", "agy", "--json", flag, "session:chosen"];
    assert.match(JSON.parse(cli([...args, "--split", "right"], env).stdout).error, /--split.*conflicts/);
    assert.ok(!existsSync(env.LOG));
    const out = cli(args, env);
    assert.equal(out.status, 0, out.stdout);
    assert.equal(JSON.parse(out.stdout).lease.sessionId, "session:chosen");
    assert.match(readFileSync(env.LOG, "utf8"), /"window".*"session:chosen"/);
  }
});

test("CLI-7 scoped Pi rejects old controls before launch and excludes subagents once", async t => {
  const { piAdapter } = await import("../src/adapters/pi.js");
  const dir = mkdtempSync(join(tmpdir(), "pi-old-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "pi");
  const marker = join(dir, "launched");
  writeFileSync(bin, '#!/bin/sh\ncase "$*" in *--help*) echo "$SUPPORT";; *) touch "$MARKER";; esac\n', { mode: 0o700 });
  const required = ["--no-extensions", "--no-mcp", "--tools", "--exclude-tools", "--rex-output-scope"];
  for (const support of [
    "--tools",
    ...required.map(missing => required.filter(f => f !== missing).join(" ")),
    required.join(" ").replace("--no-mcp", "--no-mcp-cache"),
  ]) {
    const env = { PI_CLI_PATH: bin, MARKER: marker, SUPPORT: support };
    const res = cli(["ask","new:pi","--write-dir",process.cwd(),"--headless","--json","test"], env);
    assert.equal(existsSync(marker), false);
    assert.match(JSON.parse(res.stdout).error, /requires local Pi/);
  }
  const opts = { env: { ...process.env, PI_CLI_PATH: bin, MARKER: marker, SUPPORT: required.join(" ") },
    cwd: dir, writeDir: dir, permissionProfile: "default" as const, subagentPolicy: "forbid" as const };
  for (const argv of [piAdapter.buildInteractiveLaunch(opts).command, piAdapter.buildHeadlessExec!({ ...opts, prompt: "test" }).args]) {
    assert.equal(argv.filter(f => f === "--exclude-tools").length, 1);
    assert.deepEqual(argv[argv.indexOf("--exclude-tools")+1]!.split(",").sort(), ["bash", "edit", "subagent", "write"]);
  }
  assert.equal(existsSync(marker), false);
});

test("CLI-8 register-session stores the hook directory with either advertised spelling", async t => {
  const { readPaneRegistration } = await import("../src/rex/state.js");
  const root = mkdtempSync(join(tmpdir(), "register-hook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(cli(["register-session", "--help"]).stdout, /--cwd, -c DIR/);
  for (const flag of ["--cwd", "-c"]) {
    const env = { REX_AGENTS_STATE_DIR: root, REX_BLOCK: "block:hook" + flag };
    const result = cli(["register-session", "--harness", "pi", "--session-id", "test-hook", flag, root], env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(readPaneRegistration(env.REX_BLOCK, process.pid, env)?.cwd, root);
  }
});
