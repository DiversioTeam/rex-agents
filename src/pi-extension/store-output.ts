// This helper runs in its own process whose working directory is the pinned
// output directory. Relative leaf names cannot follow a swapped parent path.
import { lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

function store() {
  const { name, text, dev, ino } = JSON.parse(readFileSync(0, "utf8"));
  const cwd = statSync(".", { bigint: true });
  if (String(cwd.dev) !== dev || String(cwd.ino) !== ino) throw Error("Directory changed");
  if (typeof name !== "string" || !name || name.startsWith(".") || /[\\/\x00-\x1f:]/.test(name) ||
      typeof text !== "string") throw Error("Expected a plain file name and text");
  const previous = lstatSync(name, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw Error("Not a regular file");
  const tmp = ".rex-" + randomUUID();
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    // Replace the directory entry instead of following a symlink or writing
    // through a hard link to a file outside the directory.
    renameSync(tmp, name);
  } catch {
    unlinkSync(tmp);
    throw Error("Output could not be saved");
  }
}

try { store(); } catch { process.exitCode = 1; }
