/**
 * Loaded before every test file (`node --import`). Tests never read the accounts of whoever runs them: a machine
 * where somebody named an account, or signed in to another one since, must give the same results as an empty one.
 * A test that needs accounts makes its own home and says so in the environment it passes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "rex-agents-tests-"));
process.env.XDG_CONFIG_HOME = join(dir, "config");
process.env.XDG_DATA_HOME = join(dir, "data");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
