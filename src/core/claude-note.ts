/**
 * Which conversation a running Claude has on its screen, in Claude's own words.
 *
 * Claude keeps one small note for each of its programs that runs, in the folder with its settings. The note
 * follows the program: when the conversation in it is changed, the note names the new one. The terminal's own
 * record of the same can be missing, as on a machine where Claude tells the terminal nothing.
 *
 * A note counts only for the program it was written for: the same number, started at the same moment. A number
 * is used again once its program is gone, and a note left behind would otherwise speak for a stranger.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** When the system started that program, in the system's own count. `null` where it keeps no such count. */
function countOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The program's name stands in brackets and may hold anything. What follows the last bracket is plain.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** When that program was started, by the clock. */
function startOf(pid: number): number | null {
  try {
    const said = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
    const at = Date.parse(said);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The conversation the Claude with that number runs now, looked for in each of the given folders. `null` when
 * no folder has a note for it, or the note is for another program that had the number before.
 */
export function claudeConversationOf(pid: number | undefined, folders: readonly string[]): string | null {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return null;
  for (const folder of new Set(folders)) {
    let note: Record<string, unknown> | null;
    try {
      note = JSON.parse(readFileSync(join(folder, "sessions", `${pid}.json`), "utf8")) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (!note || typeof note !== "object" || Number(note.pid) !== pid) continue;
    const id = note.sessionId;
    if (typeof id !== "string" || !ID.test(id)) continue;
    const count = countOf(pid);
    if (count !== null && note.procStart !== undefined && note.procStart !== null) {
      if (String(note.procStart) === count) return id;
      continue;
    }
    // Without the system's count, the time the note gives for the program's start has to be that start.
    const began = startOf(pid);
    const wrote = Number(note.startedAt);
    if (began !== null && Number.isFinite(wrote) && wrote >= began - 2000 && wrote <= began + 120_000) return id;
  }
  return null;
}
