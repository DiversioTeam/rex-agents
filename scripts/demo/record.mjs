// node scripts/demo/record.mjs CLIP [--out DIR] [--cli FILE] [--first-claude FOLDER] [--second-claude FOLDER]
// records one clip with real agents. A FOLDER holds a Claude sign-in (`.credentials.json`, `.claude.json`):
// the second is for the clip that moves a conversation to another account, the first for starting on another
// sign-in than your usual one.
// Run `pnpm build` first. Needs Rex, agg and DejaVu Sans Mono, and Claude Code and Codex signed in.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openStage } from "./stage.mjs";

const args = process.argv.slice(2);
const option = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const clip = await import(`./clips/${args[0]}.mjs`);
const out = resolve(option("--out", "docs/assets"));
mkdirSync(out, { recursive: true });

const folder = (flag) => (option(flag) ? { claude: resolve(option(flag)) } : {});
const stage = await openStage({ fixture: clip.fixture, notes: clip.notes, invented: clip.invented, cli: resolve(option("--cli", "dist/src/cli.js")), first: folder("--first-claude"), second: folder("--second-claude") });
let film;
let failed;
try {
  film = await clip.record(stage);
} catch (error) {
  failed = error;
} finally {
  try {
    if (process.env.DEMO_KEEP) {
      // For finding out why a take went as it did: the commands the agents ran and how each ended. Never the
      // conversations themselves, and nothing is kept unless this is asked for.
      const { mkdirSync, readdirSync, readFileSync, writeFileSync } = await import("node:fs");
      const ran = [];
      const walk = (dir) => {
        for (const one of readdirSync(dir, { withFileTypes: true })) {
          if (one.isDirectory()) walk(join(dir, one.name));
          else if (one.name.endsWith(".jsonl")) {
            for (const line of readFileSync(join(dir, one.name), "utf8").split("\n").filter(Boolean)) {
              try {
                const row = JSON.parse(line);
                for (const part of [row.message?.content].flat().filter((x) => x && typeof x === "object")) {
                  if (part.type === "tool_use" && part.name === "Bash") ran.push(`$ ${stage.struck(part.input?.command ?? "")}`);
                  if (part.type === "tool_result") ran.push(`${part.is_error ? "FAILED" : "ok"}: ${stage.struck(JSON.stringify(part.content)).slice(0, 600)}`);
                }
              } catch {
                // Not a row of a conversation.
              }
            }
          }
        }
      };
      try {
        walk(join(stage.home, ".claude", "projects"));
      } catch {
        // No conversation was written.
      }
      mkdirSync(process.env.DEMO_KEEP, { recursive: true });
      writeFileSync(join(process.env.DEMO_KEEP, "ran.txt"), ran.join("\n") + "\n");
    }
  } catch (error) {
    console.error(`Note: nothing was kept in ${process.env.DEMO_KEEP}: ${error.message}.`);
  } finally {
    // Whatever went wrong above, the panes are closed and the copied sign-ins removed.
    for (const note of stage.close()) console.error(`Note: ${note}.`);
  }
}
if (failed) {
  console.error(String(failed.message ?? failed));
  process.exit(1);
}
// The last picture stands for four seconds before the GIF starts again: agg gives the last frame its time
// itself, whatever the cast says after it.
const cast = join(out, `${clip.name}.cast`);
const gif = join(out, `${clip.name}.gif`);
film.cast.write(cast);
execFileSync("agg", ["--font-family", "DejaVu Sans Mono", "--font-size", "16", "--line-height", "1.3", "--theme", "github-dark",
  "--fps-cap", "8", "--last-frame-duration", "4", cast, gif], { stdio: "ignore" });
console.log(`${cast}\n${gif}`);
