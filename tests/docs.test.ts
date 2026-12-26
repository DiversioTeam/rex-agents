import "./support/own-home.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { help } from "../src/help.js";

function checkCast(raw: string) {
  const [first, ...lines] = raw.trim().split("\n");
  const header = JSON.parse(first!);
  assert.deepEqual(Object.keys(header).sort(), ["height", "version", "width"]);
  assert.equal(header.version, 2);
  assert.equal(header.width, 64);
  assert.ok(Number.isInteger(header.height) && header.height <= 20);
  let last = 0;
  let screen = "";
  for (const line of lines) {
    const [time, type, text] = JSON.parse(line);
    assert.ok(time >= last);
    last = time;
    assert.equal(type, "o");
    screen += text;
  }
  const plain = screen.replace(/\x1b\[(?:[0-9;]+m|\?25[hl])/g, "");
  assert.doesNotMatch(plain, /[\x00-\x09\x0b\x0c\x0e-\x1f]|\/(?:home|Users|tmp)\/|[a-f0-9]{24}|block:|session:|Bearer |ghp_|sk-proj-/i);
  assert.ok(plain.includes("rex-agents "));
  const rows = plain.split(/\r?\n/);
  assert.ok(rows.length <= header.height);
  for (const row of rows) assert.ok(row.length <= header.width);
  return plain;
}

test("DOC-1 recordings are output-only, fit the frame and show the promised result", () => {
  const readme = readFileSync("README.md", "utf8");
  for (const [name, evidence] of [
    ["conversation", "Turn 2 | orbit"], ["resume", "Turn 3 | temoc"],
    ["adapter", "Turn 1 | olleh"], ["fanout", "codex  429"],
    ["accounts", "claude   personal  Personal  signed in"], ["wrong-sign-in", "Nothing was started."],
    ["sharing", "on pi shares nothing"], ["takeover", "Only a person at a terminal can allow that."],
  ] as const) {
    const file = "./docs/assets/" + name;
    const cast = readFileSync(file + ".cast", "utf8");
    assert.ok(checkCast(cast).includes(evidence));
    for (const extension of [".cast", ".gif"]) assert.ok(readme.includes(file + extension));
    const gif = readFileSync(file + ".gif");
    assert.equal(gif.subarray(0, 3).toString(), "GIF");
    assert.equal(gif.at(-1), 0x3b);
    assert.throws(() => checkCast(cast + '[20,"i","input"]'));
    assert.throws(() => checkCast(cast + '[20,"o","session:private"]'));
    assert.throws(() => checkCast(cast + JSON.stringify([20, "o", "x".repeat(65)])));
  }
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
