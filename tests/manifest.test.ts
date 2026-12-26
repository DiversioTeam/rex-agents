import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { createDeclarativeAdapter, checkAdapterFile, type DeclarativeAdapterManifest } from "../src/sdk.js";

const spec = { args: ["run"], promptMode: "stdin", outputFormat: "json_field", jsonField: "answer" } as const;
const base: DeclarativeAdapterManifest = {
  schemaVersion: 1, id: "sample", displayName: "Sample", binaryNames: ["sample"], promptPrefix: "demo>",
  dialogBlockedRegex: "Allow tool", headless: { ...spec, args: ["run"] },
};

test("Reject invalid manifest types, option typos, multiplexer targets and ambiguous input modes", () => {
  const bad: [object, RegExp][] = [
    [{ id: undefined }, /id/], [{ displayName: 1 }, /displayName/], [{ supportsSubagents: "false" }, /boolean/],
    [{ readOnlyArgs: "--safe" }, /readOnlyArgs/], [{ readOnlyArgs: [" "] }, /readOnlyArgs/],
    [{ readOnlyArg: ["--safe"] }, /Unknown adapter field/], [{ dangerousArgs: true }, /dangerousArgs/],
    [{ dangerousHeadlessArgs: [null] }, /dangerousHeadlessArgs/], [{ envOverrideVar: "BAD NAME" }, /envOverrideVar/],
    [{ osc7501AppNames: "sample" }, /osc7501AppNames/], [{ binaryNames: ["./worker"] }, /binaryNames/],
    [{ binaryNames: ["/opt/bin/herdr"] }, /multiplexer/], [{ headless: null }, /headless.args/],
    [{ headless: { ...spec, promptMode: "file" } }, /promptMode/],
    [{ headless: { ...spec, outputFormat: "json" } }, /outputFormat/],
    [{ headless: { ...spec, jsonField: "" } }, /jsonField/],
    [{ headless: { ...spec, args: ["{prompt}"] } }, /prompt/],
    [{ headless: { ...spec, args: ["{prompt}{prompt}"], promptMode: "last_arg" } }, /prompt/],
    [{ headless: { ...spec, args: [1] } }, /headless.args/],
    [{ headless: { ...spec, flags: [] } }, /Unknown headless/],
  ];
  for (const [changes, error] of bad) {
    assert.throws(() => createDeclarativeAdapter({ ...base, ...changes }), error, JSON.stringify(changes));
  }
});

test("JSON replies fail closed, empty editors tolerate blank terminal rows, dialogs win", () => {
  const adapter = createDeclarativeAdapter({ ...base, envOverrideVar: "SAMPLE_BIN" });
  const plan = adapter.buildHeadlessExec!({
    cwd: process.cwd(), prompt: "hello", permissionProfile: "read-only", subagentPolicy: "forbid",
    env: { SAMPLE_BIN: process.execPath },
  });
  for (const stdout of ["", "invalid", "null", "{}", '{"answer":[]}', '{"answer":1}', '{"answer":"  "}', '{"other":"body"}']) {
    const out = plan.parseOutput(stdout, "", 0);
    assert.equal(out.ok, false);
    assert.equal(out.replyMarkdown, "");
    assert.match(out.error!, /answer/);
  }
  const good = '{"answer":"word"}';
  assert.equal(plan.parseOutput(good, "", 1).ok, false);
  assert.deepEqual(plan.parseOutput(good, "", 0), { ok: true, replyMarkdown: "word" });
  const pad = "\n".repeat(25);
  assert.equal(adapter.classifyScreen("demo> " + pad).hasUnsentDraft, false);
  assert.equal(adapter.classifyScreen("demo> draft" + pad).hasUnsentDraft, true);
  assert.equal(adapter.classifyScreen("demo>\nAllow tool" + pad).state, "dialog_blocked");
});

test("Preflight checks collisions, mode and binary availability without running the candidate", t => {
  const root = mkdtempSync(join(tmpdir(), "adapter-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "rex-agents", "adapters");
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, XDG_CONFIG_HOME: root };
  const file = join(dir, "candidate.json");
  const bin = join(root, "candidate");
  const marker = join(root, "launched");
  writeFileSync(bin, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
  const candidate = { ...base, binaryNames: [bin] };
  writeFileSync(file, JSON.stringify(candidate), { mode: 0o600 });
  const check = () => spawnSync(process.execPath, [resolve("dist/src/cli.js"), "adapters", "--check", file, "--json"],
    { env, encoding: "utf8", timeout: 5000 });
  const checked = check();
  assert.equal(checked.status, 0, checked.stdout);
  assert.equal(JSON.parse(checked.stdout).installed, true);
  assert.equal(existsSync(marker), false);
  chmodSync(bin, 0o600);
  assert.equal(checkAdapterFile(file, env).installed, false);
  writeFileSync(file, JSON.stringify({ ...candidate, binaryNames: [dir] }));
  assert.equal(checkAdapterFile(file, env).installed, false);
  for (const aliases of [["Agy"], ["SAMPLE"], ["first", "FIRST"]]) {
    writeFileSync(file, JSON.stringify({ ...candidate, aliases }));
    assert.throws(() => checkAdapterFile(file, env), /collides/);
  }
  chmodSync(file, 0o666);
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.match(JSON.parse(invalid.stdout).error, /writable/);
  assert.throws(() => checkAdapterFile(dir, env), /regular/);
  const registry = new AdapterRegistry([createDeclarativeAdapter(base)]);
  assert.throws(() => registry.register(createDeclarativeAdapter({ ...base, id: "two", aliases: ["SAMPLE"] })), /collides/);
  assert.equal(registry.get("two"), undefined);
  assert.equal(registry.list().length, 1);
});

test("One-shot adapters execute headless and cannot participate in pane discovery, spawn or fanout", async () => {
  const { fanoutPeers } = await import("../src/core/fanout.js");
  const { spawnPeerInRex, runHeadlessPeer } = await import("../src/core/spawn.js");
  const manifest = { ...base, interactiveTui: false, binaryNames: [resolve("examples/rex-demo")],
    headless: { ...base.headless!, args: ["--stdio"] } };
  assert.throws(() => createDeclarativeAdapter({ ...manifest, headless: undefined }), /headless launch/);
  const adapter = createDeclarativeAdapter(manifest);
  const registry = new AdapterRegistry([adapter]);
  assert.equal(adapter.capabilities.interactiveTui, false);
  assert.equal(adapter.detectProcess({
    blockId: "block:test", title: "", statusRecords: [], resumeRecords: [],
    process: { foreground: { pid: 1, name: "rex-demo", path: manifest.binaryNames[0] } },
  }), null);
  const rex = new Proxy({} as import("../src/rex/client.js").RexClient, {
    get(_obj, key) {
      if (key === "server") return undefined;
      throw new Error("Unexpected Rex operation " + String(key));
    },
  });
  await assert.rejects(spawnPeerInRex(rex, registry, { harness: adapter.id }), /only supports --headless/);
  await assert.rejects(fanoutPeers(rex, registry, { harnesses: [adapter.id], prompt: "hello" }), /only supports --headless/);
  const out = await runHeadlessPeer(registry, { harness: adapter.id, cwd: process.cwd(), prompt: "hello", env: { PATH: process.env.PATH } });
  assert.equal(out.replyMarkdown, "Turn 1 | olleh");
});

test("ADAPTER-3 checking the source of a symlinked installation does not collide with itself", t => {
  const root = mkdtempSync(join(tmpdir(), "rex-linked-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "rex-agents", "adapters");
  mkdirSync(dir, { recursive: true });
  const source = join(root, "source.json");
  const installed = join(dir, "installed.json");
  writeFileSync(source, JSON.stringify(base), { mode: 0o600 });
  symlinkSync(source, installed);
  const env = { XDG_CONFIG_HOME: root };
  for (const path of [source, installed]) assert.equal(checkAdapterFile(path, env).id, base.id);
  writeFileSync(join(dir, "second.json"), JSON.stringify(base), { mode: 0o600 });
  assert.throws(() => checkAdapterFile(source, env), /collides/);
});
