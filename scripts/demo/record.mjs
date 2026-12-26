// node scripts/demo/record.mjs CLIP [--out DIR] [--cli FILE] [--second-claude FOLDER]: records one clip with
// real agents. FOLDER holds a second Claude sign-in (`.credentials.json`, `.claude.json`) for the clip that
// moves a conversation to another account.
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

const second = option("--second-claude");
const stage = await openStage({ fixture: clip.fixture, cli: resolve(option("--cli", "dist/src/cli.js")), second: second ? { claude: resolve(second) } : {} });
let film;
let failed;
try {
  film = await clip.record(stage);
} catch (error) {
  failed = error;
} finally {
  for (const note of stage.close()) console.error(`Note: ${note}.`);
}
if (failed) {
  console.error(String(failed.message ?? failed));
  process.exit(1);
}
const cast = join(out, `${clip.name}.cast`);
const gif = join(out, `${clip.name}.gif`);
film.cast.write(cast);
execFileSync("agg", ["--font-family", "DejaVu Sans Mono", "--font-size", "16", "--line-height", "1.3", "--theme", "github-dark",
  "--fps-cap", "8", "--last-frame-duration", "0.1", cast, gif], { stdio: "ignore" });
console.log(`${cast}\n${gif}`);
