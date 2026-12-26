import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Exercise the built entry point with a deterministic terminal width.
// Disable external binary probes and user manifests in this fixture.
test("TERM-1 help and adapter fields stay readable across terminal widths", t => {
  const root = mkdtempSync(join(tmpdir(), "terminal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const width of [39, 76, 144, 192]) {
    for (const args of [["ask", "--help"], ["adapters"]]) {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e",
        `Object.defineProperty(process.stdout, "columns", {value: ${width}}); await import("./dist/src/cli.js");`,
        "cli", ...args], {
        encoding: "utf8", env: { HOME: root, XDG_CONFIG_HOME: root, PATH: "", OPENCODE_CLI_PATH: join(root, "none") },
      });
      assert.equal(result.status, 0, result.stderr);
      const text = result.stdout;
      const screen = args[0] === "ask" ? text.split("\nExample\n")[0]! : text;
      for (const line of screen.split("\n")) assert.ok(line.length <= width, `${width} columns: ${line}`);
      if (args[0] === "ask") assert.match(text, /--allow-privileged-target/);
      else for (const label of ["codex", "interactive", "effort", "dangerous"]) assert.ok(text.includes(label));
    }
  }
});

test("TERM-2 wrapped command descriptions align with their shorter neighbors", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    'Object.defineProperty(process.stdout, "columns", {value: 76}); await import("./dist/src/cli.js");',
    "cli", "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  const rows = result.stdout.split("\n");
  const column = (name: string, token: string) => rows.find(line => line.startsWith("  " + name + " "))!.indexOf(token);
  assert.equal(column("doctor", "Check"), column("hosts", "List"));
  assert.equal(column("fanout", "Ask"), column("hosts", "List"));
});
