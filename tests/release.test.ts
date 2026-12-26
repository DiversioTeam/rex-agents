import "./support/own-home.js";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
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
  // A squash has the reviewed tree but does not contain the reviewed commit.
  const tree = git("rev-parse", "HEAD^{tree}");
  const squash = git("commit-tree", tree, "-m", "squash");
  git("reset", "--hard", squash);
  const clone = join(cwd, "checkout");
  git("clone", "-q", "--single-branch", pathToFileURL(cwd).href, clone);
  const local = (...args: string[]) => git("-C", clone, ...args);
  local("config", "user.name", "Test");
  local("config", "user.email", "test@example.invalid");
  const hasHead = () => spawnSync("git", ["cat-file", "-e", head], { cwd: clone }).status === 0;
  const check = (snippet: string, success: boolean) => {
    const res = spawnSync("bash", ["-c", `
      gh() { case "$*" in *mergeCommit*) git rev-parse origin/main ;; *) echo "$verified_head" ;; esac; }
      git() { if [[ "$1" == push ]]; then echo simulated; else command git "$@"; fi; }
      ${snippet}
      echo "survived $?"
    `], { cwd: clone, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", pr: "1", verified_head: head }, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, success ? /simulated\nsurvived 0/ : /survived 1/, res.stderr);
  };
  assert.notEqual(squash, head);
  assert.equal(hasHead(), false);
  check(code.replace(' "refs/pull/$pr/head"', ""), false);
  assert.equal(hasHead(), false);
  assert.equal(local("tag"), "");
  check(code, true);
  assert.equal(hasHead(), true);
  assert.equal(local("rev-parse", "v1.2.3^{}"), squash);
  local("tag", "-d", "v1.2.3");
  writeFileSync(join(cwd, "extra"), "changed");
  git("add", "extra");
  git("commit", "-qm", "unreviewed");
  check(code, false);
  assert.equal(local("tag"), "");
});

test("RELEASE-2 formula is generated from the archive and skip instructions are visible", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "formula-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "formula.rb");
  writeFileSync(join(dir, "checksums.txt"), "a".repeat(64) + "  rex-agents_1.2.3.tar.gz\n");
  execFileSync("bash", ["scripts/write-homebrew-formula.sh", "1.2.3", dir, output]);
  const formula = readFileSync(output, "utf8");
  assert.doesNotMatch(formula, /^  version /m);
  assert.ok(formula.match(/desc "(.+)"/)![1]!.length < 80);
  assert.ok(formula.includes("rex-agents_1.2.3.tar.gz"));
  const summary = join(dir, "summary");
  execFileSync("bash", ["scripts/update-tap.sh", "v1.2.3"], {
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary },
  });
  assert.match(readFileSync(summary, "utf8"), /skipped[\s\S]*write-homebrew-formula\.sh/);
});

for (const branch of ["main", "stable/tap"]) {
  test(`RELEASE-2 compare the published formula on ${branch} even if git push returns success`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "tap-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const remote = join(dir, "remote");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", branch, remote);
    git("-C", remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "initial");
    git("-C", remote, "config", "receive.denyCurrentBranch", "updateInstead");
    mkdirSync(join(dir, "release-dist"));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "release-dist/checksums.txt"), "a".repeat(64) + "  rex-agents_1.2.3.tar.gz\n");
    for (const name of ["update-tap.sh", "write-homebrew-formula.sh"]) {
      writeFileSync(join(dir, "scripts", name), readFileSync("scripts/" + name));
    }
    const env = {
      PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: "file", TAP_TOKEN: "test",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file://" + remote + ".insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/DiversioTeam/homebrew-tap.git",
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
    };
    const run = () => spawnSync("bash", ["scripts/update-tap.sh", "v1.2.3"], { cwd: dir, env, encoding: "utf8" });
    const published = run();
    assert.equal(published.status, 0, published.stderr);
    assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Verified Homebrew/);
    assert.equal(run().status, 0);
    writeFileSync(join(dir, "release-dist/checksums.txt"), "b".repeat(64) + "  rex-agents_1.2.3.tar.gz\n");
    // The isolated remote changes the formula after accepting the update.
    writeFileSync(join(remote, ".git/hooks/post-receive"), `#!/bin/sh
git update-ref refs/heads/${branch} HEAD~1
`, { mode: 0o755 });
    assert.notEqual(run().status, 0);
  });
}

test("RELEASE-1 recovery reads its version from the checked-out release", () => {
  const block = readFileSync("docs/runbooks/release.md", "utf8").split("```bash")[2]!.split("```")[0]!;
  const res = spawnSync("bash", ["-u", "-c", `
    unset version
    gh() { echo "$3"; exit 0; }
    ${block}
  `], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), "v" + JSON.parse(readFileSync("package.json", "utf8")).version);
});
