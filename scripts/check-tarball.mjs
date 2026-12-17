#!/usr/bin/env node
// Verifies the packed @diversio/rex-agents tarball as a consumer receives it:
//   node scripts/check-tarball.mjs                 (packs to temp dir and verifies)
//   node scripts/check-tarball.mjs --manifest-only (checks package.json before install)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const LIFECYCLE_SCRIPT =
  /^(?:(?:pre|post)?(?:install|prepare|publish|pack|uninstall|version|shrinkwrap)|prepublishOnly|dependencies|pnpm:devPreinstall)$/;
const CONSUMER_DEP_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundleDependencies",
  "bundledDependencies",
];

const ALLOWED_PACKAGED_FILES = [
  /^package\.json$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE$/,
  /^dist\/src\/.+\.(js|d\.ts|js\.map)$/,
  /^skills\/rex-agents\/(SKILL\.md|references\/.+\.md)$/,
];

const REQUIRED_PACKAGED_FILES = [
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "dist/src/cli.js",
  "dist/src/index.js",
  "dist/src/index.d.ts",
  "dist/src/sdk.js",
  "dist/src/sdk.d.ts",
  "dist/src/pi-extension/index.js",
  "dist/src/pi-extension/index.d.ts",
  "skills/rex-agents/SKILL.md",
  "skills/rex-agents/references/adapters.md",
  "skills/rex-agents/references/subagents.md",
];

const SECRET_SHAPES = [
  ["slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["slack app token", /\bxapp-[A-Za-z0-9-]{10,}/],
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["1password token", /\bops_[A-Za-z0-9_-]{20,}/],
  ["aws key id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}/],
];

function collectExportTargets(value, targets = []) {
  if (typeof value === "string") targets.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectExportTargets(v, targets));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => collectExportTargets(v, targets));
  return targets;
}

function checkManifest(pkg) {
  for (const name of Object.keys(pkg.scripts ?? {})) {
    assert.equal(
      LIFECYCLE_SCRIPT.test(name),
      false,
      `package.json must not define lifecycle script "${name}"`,
    );
  }
  for (const field of CONSUMER_DEP_FIELDS) {
    const val = pkg[field];
    const count = Array.isArray(val) ? val.length : val && typeof val === "object" ? Object.keys(val).length : 0;
    assert.equal(count, 0, `package.json must have empty ${field}`);
  }
  assert.ok(pkg.exports && typeof pkg.exports === "object", "package.json must define exports map");
  for (const target of collectExportTargets(pkg.exports)) {
    assert.ok(target.startsWith("./") && !target.includes(".."), `Invalid export target: ${target}`);
  }
}

const rootPkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
checkManifest(rootPkg);

if (process.argv[2] === "--manifest-only") {
  console.log("Manifest check passed (zero lifecycle scripts, zero runtime dependencies).");
  process.exit(0);
}

const tempRoot = mkdtempSync(join(tmpdir(), "rex-agents-tarball-"));
try {
  const packDir = join(tempRoot, "pack");
  const extractDir = join(tempRoot, "extract");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(extractDir, { recursive: true });

  execFileSync("pnpm", ["--config.ignore-scripts=true", "pack", "--pack-destination", packDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tgzName = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  assert.ok(tgzName, "pnpm pack did not produce a .tgz archive");
  const tgzPath = join(packDir, tgzName);
  const tgzBytes = statSync(tgzPath).size;

  execFileSync("tar", ["-xzf", tgzPath, "-C", extractDir]);
  const pkgDir = join(extractDir, "package");

  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(relative(pkgDir, full).split(sep).join("/"));
    }
  };
  walk(pkgDir);

  for (const file of files) {
    assert.ok(
      ALLOWED_PACKAGED_FILES.some((re) => re.test(file)),
      `Unexpected file leaked into npm tarball: ${file}`,
    );
    const content = readFileSync(join(pkgDir, file), "utf8");
    for (const [label, pattern] of SECRET_SHAPES) {
      assert.equal(pattern.test(content), false, `Credential shape (${label}) found in ${file}`);
    }
  }

  for (const req of REQUIRED_PACKAGED_FILES) {
    assert.ok(files.includes(req), `Required file missing from npm tarball: ${req}`);
  }

  const packedPkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  checkManifest(packedPkg);
  for (const target of collectExportTargets(packedPkg.exports)) {
    assert.ok(files.includes(target.slice(2)), `Export target missing from archive: ${target}`);
  }

  // Verify every exported subpath imports cleanly in an isolated consumer directory
  const consumerDir = join(tempRoot, "consumer");
  const pkgLink = join(consumerDir, "node_modules", ...packedPkg.name.split("/"));
  mkdirSync(dirname(pkgLink), { recursive: true });
  symlinkSync(pkgDir, pkgLink, "dir");
  const rootTypesDir = resolve("node_modules/@types");
  if (existsSync(rootTypesDir)) {
    symlinkSync(rootTypesDir, join(consumerDir, "node_modules", "@types"), "dir");
  }

  const specifiers = [];
  for (const subpath of Object.keys(packedPkg.exports)) {
    const specifier = subpath === "." ? packedPkg.name : `${packedPkg.name}/${subpath.replace(/^\.\//, "")}`;
    specifiers.push(specifier);
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "await import(process.argv[1]);", specifier],
      { cwd: consumerDir, encoding: "utf8" },
    );
    assert.equal(
      run.status,
      0,
      `Consumer ESM import failed for ${specifier}: ${(run.stderr || run.stdout || "").trim()}`,
    );
  }

  const tscBin = resolve("node_modules/.bin/tsc");
  if (existsSync(tscBin)) {
    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify({ name: "consumer", private: true, type: "module" }),
    );
    writeFileSync(
      join(consumerDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          types: ["node"],
          strict: true,
          skipLibCheck: false,
          noEmit: true,
        },
        include: ["check-types.ts"],
      }),
    );
    const typeImports = specifiers
      .map((s, i) => `import type * as _m${i} from ${JSON.stringify(s)};\nexport type _T${i} = typeof _m${i};`)
      .join("\n");
    writeFileSync(join(consumerDir, "check-types.ts"), `${typeImports}\n`);
    const tc = spawnSync(tscBin, ["-p", join(consumerDir, "tsconfig.json")], {
      cwd: consumerDir,
      encoding: "utf8",
    });
    assert.equal(
      tc.status,
      0,
      `Consumer .d.ts typecheck failed: ${(tc.stdout || tc.stderr || "").trim()}`,
    );
  }

  console.log(`Packed tarball check passed (${files.length} files, ${tgzBytes} bytes, ${specifiers.length} exports verified).`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
