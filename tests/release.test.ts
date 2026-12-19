import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";

test("RELEASE-1 runbook isolates failures and tags only the reviewed tree", (t) => {
  const code = readFileSync("docs/runbooks/release.md", "utf8").split("```bash")[1]!.split("```")[0]!;
  assert.match(code, /^\s*\(\s+set -euo pipefail/);
  const cwd = mkdtempSync(join(tmpdir(), "tag-test-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(cwd, "package.json"), '{"version":"1.2.3"}');
  writeFileSync(join(cwd, "CHANGELOG.md"), "## 1.2.3 - 2026-01-01\n");
  git("add", ".");
  git("commit", "-qm", "release");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/1/head", head);
  git("remote", "add", "origin", cwd);
  const check = (success: boolean) => {
    const res = spawnSync("bash", ["-c", `
      gh() { case "$*" in *mergeCommit*) git rev-parse main ;; *) echo "$verified_head" ;; esac; }
      git() { if [[ "$1" == push ]]; then echo simulated; else command git "$@"; fi; }
      ${code}
      echo "survived $?"
    `], { cwd, env: { ...process.env, pr: "1", verified_head: head }, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, success ? /simulated\nsurvived 0/ : /survived 1/);
  };
  check(true);
  assert.equal(git("rev-parse", "v1.2.3^{}"), head);
  git("tag", "-d", "v1.2.3");
  writeFileSync(join(cwd, "extra"), "changed");
  git("add", ".");
  git("commit", "-qm", "unreviewed");
  check(false);
  assert.equal(git("tag"), "");
});
