// node scripts/demo/stills.mjs CAST SECONDS... [--out DIR]
// For looking at a clip, or showing it to a reviewer: the picture at each of the given seconds as a GIF of one
// frame (NAME-1.gif, NAME-2.gif, …; 99 is the end), and NAME.txt with the same frames as plain text.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
const at = args.indexOf("--out");
const out = resolve(at >= 0 ? args[at + 1] : ".");
const [cast, ...seconds] = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
if (!cast || !seconds.length) {
  console.error("node scripts/demo/stills.mjs CAST SECONDS... [--out DIR]");
  process.exit(2);
}
const name = basename(cast).replace(/\.cast$/, "");
const [head, ...lines] = readFileSync(cast, "utf8").trim().split("\n");
// A frame that writes nothing only lets the picture before it stand.
const frames = lines.map((line) => JSON.parse(line)).filter(([, , text]) => text);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "stills-"));
const texts = [`# ${name}: ${JSON.parse(lines.at(-1))[0]} seconds, ${frames.length} pictures\n`];
try {
  seconds.forEach((second, i) => {
    const upTo = frames.filter(([time]) => time <= Number(second));
    const shown = upTo.length ? upTo : frames.slice(0, 1);
    const one = join(work, `${i}.cast`);
    // Every frame is painted whole, so the last one alone is the picture at that second.
    writeFileSync(one, [head, JSON.stringify([0, "o", `\x1b[?25l\x1b[2J${shown.at(-1)[2].replace(/^\x1b\[\?25l\x1b\[2J/, "")}`])].join("\n") + "\n");
    execFileSync("agg", ["--font-family", "DejaVu Sans Mono", "--font-size", "16", "--line-height", "1.3", "--theme", "github-dark",
      "--last-frame-duration", "1", one, join(out, `${name}-${i + 1}.gif`)], { stdio: "ignore" });
    texts.push(`## ${name}-${i + 1}.gif (at ${shown.at(-1)[0]}s)\n${shown.at(-1)[2].replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n/g, "\n")}\n`);
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
writeFileSync(join(out, `${name}.txt`), texts.join("\n"));
console.log(join(out, `${name}.txt`));
