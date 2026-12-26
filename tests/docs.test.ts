import "./support/own-home.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { help } from "../src/help.js";

/** What no recording may show, on whatever machine it was made. The recorder knows that machine's own words too. */
const NEVER = [
  /[\x00-\x09\x0b\x0c\x0e-\x1f]/, /\/(?:home|Users)\/[^\s/]/, /[\w.+-]+@(?!example\.com\b)[\w-]+\.[a-z]{2,}/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, /\b[0-9a-f]{24,}\b/i, /(?:block|session|window):[0-9a-f]/i, /request_id=[0-9a-f]/i, /REX_AGENTS_EOF:[0-9a-f]/i, /\b[0-9a-f]{6,} (?:---|-->)/i,
  /Bearer |ghp_|sk-proj-|sk-ant-|xox[a-z]-/, /You've used \d/,
];

/**
 * One recording: every frame a whole picture of the same size, nothing typed into it, nothing in it that names a
 * person, a machine or a pane, and every `rex-agents` command in it one this version has, with flags it takes.
 * Returns what the frames say, one text for each.
 */
function checkClip(raw: string): string[] {
  const [first, ...lines] = raw.trim().split("\n");
  const header = JSON.parse(first!);
  assert.deepEqual(Object.keys(header).sort(), ["height", "version", "width"]);
  assert.equal(header.version, 2);
  // Two panes of 46 columns side by side: 954 pixels at the size the README's pictures are made.
  assert.equal(header.width, 97);
  assert.ok(Number.isInteger(header.height) && header.height >= 24 && header.height <= 28);
  let last = 0;
  const frames: string[] = [];
  for (const line of lines) {
    const [time, type, text] = JSON.parse(line);
    assert.ok(time >= last);
    last = time;
    assert.equal(type, "o");
    // Nothing written: the last picture stands a while longer.
    if (text === "") continue;
    const painted = frames.length ? text : text.replace(/^\x1b\[\?25l\x1b\[2J/, "");
    assert.ok(painted.startsWith("\x1b[H"), "A frame is painted whole, from the top left");
    const plain = painted.replace(/\x1b\[(?:[0-9;]*m|H|K)/g, "");
    for (const pattern of NEVER) assert.doesNotMatch(plain, pattern);
    const rows = plain.split("\r\n");
    assert.equal(rows.length, header.height);
    for (const row of rows) assert.ok([...row].length <= header.width, "A row is wider than the frame");
    frames.push(plain);
  }
  // Long enough to follow, short enough to watch to the end.
  assert.ok(last >= 10 && last <= 35, `A clip of ${last} seconds`);
  // The commands, read pane by pane: a command goes on over the rows under it until an empty one.
  const commands = help().split("\n").flatMap((row) => row.match(/^  ([a-z-]+) +/)?.[1] ?? []);
  const seen = new Set<string>();
  for (const frame of frames) {
    const panes = new Map<number, string[]>();
    for (const row of frame.split("\r\n")) row.split("│").forEach((part, at) => panes.set(at, [...(panes.get(at) ?? []), part]));
    for (const rows of panes.values()) {
      for (let r = 0; r < rows.length; r++) {
        if (!/\$ rex-agents /.test(rows[r]!)) continue;
        let typed = rows[r]!.slice(rows[r]!.indexOf("rex-agents ")).trimEnd();
        // At a terminal's prompt a person types it, on one row: it is read once something stands under it,
        // not while it is still being typed. An agent's command is drawn whole, over the rows under it.
        const terminal = /^\s*\S+ \$ rex-agents /.test(rows[r]!);
        if (terminal && !rows.slice(r + 1).some((row) => row.trim())) continue;
        for (let more = r + 1; !terminal && more < rows.length && rows[more]!.trim() && !/^\s*[●✻❯•›]/.test(rows[more]!); more++) typed += " " + rows[more]!.trim();
        // Up to the question, which may say anything, and without what the tool adds after a command that ran.
        seen.add(typed.split('"')[0]!.replace(/…/g, "").trim());
      }
    }
  }
  for (const typed of seen) {
    const [, command, ...rest] = typed.split(/\s+/);
    assert.ok(commands.includes(command!), `No such command: ${typed}`);
    const page = help(command);
    for (const flag of rest.filter((word) => word.startsWith("--"))) assert.ok(new RegExp(`(^|[\\s,])${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\s=,.:]|$)`, "m").test(page), `${command} takes no ${flag}: ${typed}`);
  }
  return frames;
}

const frameOf = (rows: string[], height: number) => JSON.stringify([30, "o", "\x1b[H" + [...rows, ...Array(height - rows.length).fill("")].join("\x1b[K\r\n")]);

test("DOC-1 recordings show whole frames, nothing private, and only commands this version has", async () => {
  const readme = readFileSync("README.md", "utf8");
  let all = 0;
  for (const [name, shows] of [
    ["ask", "rex-agents ask @reviewer"], ["fanout", "rex-agents fanout --harnesses"], ["move", "rex-agents account move --self"],
    ["accounts", "rex-agents account"],
  ] as const) {
    // What the clip's project told its agent is what the README shows.
    const clip = await import(pathToFileURL(resolve("scripts/demo/clips", name + ".mjs")).href);
    if (clip.notes) assert.ok(readme.includes(clip.notes.trim()), `The README does not show the CLAUDE.md lines of ${name}`);
    const file = "./docs/assets/" + name;
    const cast = readFileSync(file + ".cast", "utf8");
    const frames = checkClip(cast);
    assert.ok(frames.some((frame) => frame.replace(/│\s*│/g, "").includes(shows) || frame.includes(shows)), `${name} does not show ${shows}`);
    // The bar of steps is under every frame, and its last step is the one lit in the last picture.
    assert.ok(frames.every((frame) => /\n  1 [^\n]*→[^\n]*$/.test(frame)));
    const steps = frames.at(-1)!.split("\n").at(-1)!.split("→").length;
    const ending = cast.trimEnd().split("\n").map((line) => JSON.parse(line)[2]).filter((text) => typeof text === "string" && text).at(-1) as string;
    assert.ok(ending.split("\r\n").at(-1)!.includes(`\x1b[1;38;2;103;219;213m${steps} `), `${name} does not end on its last step`);
    for (const extension of [".cast", ".gif"]) assert.ok(readme.includes(file + extension));
    const gif = readFileSync(file + ".gif");
    assert.equal(gif.subarray(0, 3).toString(), "GIF");
    assert.equal(gif.at(-1), 0x3b);
    // As wide as the README shows it without making the type small, and light enough for a phone.
    assert.ok(gif.readUInt16LE(6) >= 900 && gif.readUInt16LE(6) <= 1000, `${name}.gif is ${gif.readUInt16LE(6)} pixels wide`);
    assert.ok(gif.length <= 1_000_000, `${name}.gif is ${gif.length} bytes`);
    all += gif.length;

    // The check bites: something typed, an address, a home folder, a pane's ID, somebody's plan, a command or a
    // flag that does not exist (from an agent, and typed at a terminal), a row too wide, a frame that is not whole.
    const height = JSON.parse(cast.split("\n")[0]!).height;
    const bar = "  1 you ask  →  2 done";
    for (const wrong of [
      '[30,"i","input"]', frameOf(["ada@lovelace.dev", bar], height), frameOf([["", "home", "ada", "notes"].join("/"), bar], height),
      frameOf(["block:01a2b3a1-d2d9-76fe-9886-fa3b7ceb3b0c", bar], height), frameOf(["You've used 94% of your weekly limit", bar], height),
      frameOf(["│ $ rex-agents summon @reviewer │", bar], height), frameOf(["│ $ rex-agents ask @reviewer --quietly │", bar], height),
      frameOf(["│payments-api $ rex-agents acount │", "│harness  account │", bar], height),
      frameOf(["x".repeat(98), bar], height), JSON.stringify([30, "o", "a row on its own"]), frameOf(["one row too few"], height - 1),
]) assert.throws(() => checkClip(cast + wrong), Error, wrong.slice(0, 60));
    checkClip(cast + frameOf(["│ $ rex-agents ask @reviewer --read-only │", "│   \"Why?\" │", bar], height));
    // A command a person has not finished typing is no command yet.
    checkClip(cast + frameOf(["│payments-api $ rex-agents ac │", bar], height));
  }
  assert.ok(all <= 2_200_000, `The clips weigh ${all} bytes together`);

  // A pane that has closed keeps its answer from the first row: not the input box that went with it, and not
  // the rows only rex-agents reads. One that is too long for its place ends in dots.
  const { answered } = await import(pathToFileURL(resolve("scripts/demo/film.mjs")).href);
  const kept = (rows: string[], height: number) => (answered(rows, height) as string[]).map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
  const rule = "─".repeat(46);
  const codex = ["› [REX-AGENTS PEER REQUEST | request_id=0123456789abcdef0123456789abcdef", "", "• BEGIN-0123abcd", "  Yes: one key for all retries.", "  A 504 may hide a charge.", "  END-0123abcd", "", rule, "› Ask Codex to do anything", rule, "  ← for agents"];
  assert.deepEqual(kept(codex, 4), ["  Yes: one key for all retries.", "  A 504 may hide a charge.", "", ""]);
  const claude = ["❯ [REX-AGENTS PEER REQUEST | request_id=0123456789abcdef", "● Read 2 files", "● Yes: one key.", "  It is made before the loop.", "  The notes say why.", "", "✻ Worked for 5s", "", rule, "❯ ", rule, "  plan mode on"];
  assert.deepEqual(kept(claude, 3), ["● Yes: one key.", "  It is made before the loop.", "  …"]);
  assert.deepEqual(kept([], 2), ["", ""]);
});

function checkInventory(doc: string) {
  const ids = [...doc.matchAll(/^\| (F\d{3}) \|/gm)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (let i = 1; i <= 25; i++) assert.ok(ids.includes("F" + String(i).padStart(3, "0")));
  for (const [, command] of help().matchAll(/^  ([a-z-]+) +/gm)) {
    assert.ok(doc.toLowerCase().includes(command!), "Missing command " + command);
  }
}

test("DOC-2 every command is discoverable in the stable feature inventory", () => {
  const doc = readFileSync("docs/quality/FEATURES.md", "utf8");
  checkInventory(doc);
  assert.throws(() => checkInventory(doc.replace("F001", "F002")));
  assert.throws(() => checkInventory(doc.replace(/fanout/gi, "many")));
});
