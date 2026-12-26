// Films a stage: reads the panes several times a second, draws them side by side with a row of steps under
// them, and keeps every frame that differs from the one before. Nothing that may not be shown reaches a file:
// a frame that holds one of the stage's own words ends the take.
import { setTimeout as delay } from "node:timers/promises";
import { Cast } from "./cast.mjs";
import { frame, plain, screen } from "./panes.mjs";

const ESC = "\x1b";
const LIT = ESC + "[1;38;2;103;219;213m";
const DONE = ESC + "[38;2;240;246;255m";
const LATER = ESC + "[38;2;110;124;148m";
const RESET = ESC + "[0m";
const GREY = ESC + "[38;2;110;124;148m";

/** IDs that rex-agents and Rex print. Each is drawn as one `…`: there, and unread. */
export const IDS = [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, /\b[0-9a-f]{12,}\b/i,
  // A pane's, a session's or a window's own number, also when a narrow pane wrapped it.
  /(?<=\b(?:block|session|window):)[0-9a-f-]+/i,
  // A request's number, also the part of it that a narrow pane wrapped onto the next row.
  /(?<=request_id=)[0-9a-f]+/i, /(?<=\b(?:BEGIN|END)-)[0-9a-f]+/, /^\s*[0-9a-f]{3,}(?=\s+---\s*$)/i,
  // The mark at the end of an answer, and what a narrow pane wrapped of it.
  /(?<=REX_AGENTS_EOF:)[0-9a-f]+/i, /^\s*[0-9a-f]{3,}(?=\s*-->)/i,
  // An address, wherever a tool prints one ("Copied to …" after a move). The check below still stops a take
  // for one that was not drawn as dots whole.
  // An address, with the full stop of the sentence it ends.
  /[\w.+-]+@[\w-]+\.[a-z]{2,}\.?(?=\s|$)/i, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i,
  // The row of periods that makes a short question long enough for Codex to fold it.
  /\.{8,}/,
  // Codex counts, at its foot, that it was started with an option: the recorder's doing, not the person's.
  { away: /\s*⚠ \d+(?: warnings?)? · f2(?: to view)?/ }];

/**
 * For a pane's `skip`: the note with which rex-agents pads a short question so that Codex folds it into one
 * item. It tells the agent to ignore it, and a viewer should not have to wonder about it either.
 */
/** For a pane's `skip`: Claude Code's notice that its makers have written, which a fresh pane shows first. */
export const MAIL = { from: /You've got mail/, to: /notices? hidden/, any: /You've got mail|Code team ·\s*$|\/letter to open|notices? hidden/ };

export const PADDING = { from: /LENGTH NOTE:/, to: /don't mention it\./, any: /LENGTH NOTE:|long enough for your editor|checked before it is sent|don't mention it\./ };

/** What a clip may never show, whatever machine it is recorded on. The stage adds that machine's own words. */
export const NEVER = [/[\w.+-]+@(?!example\.com\b)[\w-]+\.[a-z]{2,}/i, /(?:block|session|window):[0-9a-f]/i, /\/(home|Users)\/[^\s/]+/, /\b(sk|pk|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{12,}/];

const MARK = /^\s*[•●]?\s*(?:BEGIN|END)-[0-9a-f]+\s*$/;

/**
 * What a pane that has closed keeps in its place: its last answer from the first row on, greyed. The input
 * box under it is gone with the pane, and so are the rows that only rex-agents reads (the request it typed,
 * the marks around the answer). An answer with more rows than the place has ends in `…`.
 */
export function answered(rows, height) {
  let said = rows.map(plain);
  const rules = said.flatMap((row, i) => /^\s*─{5,}\s*$/.test(row) ? [i] : []);
  if (rules.length >= 2) said = said.slice(0, rules.at(-2));
  const begin = said.findLastIndex((row) => /^\s*[•●]?\s*BEGIN-[0-9a-f]+\s*$/.test(row));
  const bullet = said.findLastIndex((row) => /^\s*[•●] /.test(row));
  said = said.slice(begin >= 0 ? begin + 1 : Math.max(bullet, 0)).filter((row) => !MARK.test(row) && !/REX-AGENTS PEER REQUEST/.test(row));
  while (said.length && !said.at(-1).trim()) said.pop();
  while (said.length && !said[0].trim()) said.shift();
  if (said.length > height) said = [...said.slice(0, height - 1), "  …"];
  return [...said, ...Array(height - said.length).fill("")].map((row) => GREY + row + RESET);
}

export class Film {
  /**
   * `panes` is a row of columns, each `cols` wide: one pane { block, title, note }, or several in a list, one
   * above the other, sharing the column's `rows`. A pane without a block is an empty place, until `show` puts
   * one there. `after` is its note once it has closed (its place then keeps its answer, see `answered`), `tall` the rows the pane really has when that is more than its place shows: a tool in a pane of a dozen rows keeps nothing of an answer but its last rows, and there is then no answer to keep. `skip` a notice it does not show (or a list of them). `steps` is the row of steps under the picture.
   */
  constructor(stage, { panes, cols = 46, rows = 20, steps = [], perSecond = 8, idle = 1.2, dots = [] }) {
    const columns = panes.map((column) => [column].flat());
    // `dots`: what this clip draws as dots beside the IDs. For one known place where a tool names the account,
    // never as a way around the check below, which still stops a take for the same word anywhere else.
    Object.assign(this, { stage, columns, panes: columns.flat(), cols, rows, steps, perSecond, step: 0, active: 0, running: false, texts: [], dots: [...IDS, ...dots] });
    for (const column of columns) {
      // Every box has a top and a bottom edge of its own.
      const each = Math.floor((rows + 2 - 2 * column.length) / column.length);
      column.forEach((pane, i) => Object.assign(pane, { cols, rows: i === 0 ? rows + 2 - 2 * column.length - each * (column.length - 1) : each }));
    }
    this.cast = new Cast(columns.length * (cols + 2) + columns.length - 1, rows + 4, { idle });
    for (const pane of this.panes) if (pane.block) stage.resize(pane.block, pane.cols, pane.tall ?? pane.rows);
  }

  /** Puts a pane in place `i`, or with no block empties the place. */
  show(i, block, more = {}) {
    Object.assign(this.panes[i], { block, kept: undefined, all: undefined, ...more });
    if (block) this.stage.resize(block, this.panes[i].cols, this.panes[i].tall ?? this.panes[i].rows);
  }

  /** What place `i` shows, or nothing when its pane has closed. */
  look(pane) {
    if (!pane.block) return pane.kept ?? [];
    try {
      // The invented home is drawn as a home is written: `~`.
      let rows = this.stage.capture(pane.block).split(this.stage.home).join("~").replace(/\n$/, "").split("\n");
      // `skip`: a notice of the tool's own that the clip does not show, from its first row to its last. Its
      // rows are taken out and the rows above come down in their place. The README says what was left out.
      for (const skip of [pane.skip ?? []].flat()) {
        const said = rows.map(plain);
        const to = said.findIndex((row) => skip.to.test(row));
        const from = said.findIndex((row) => skip.from.test(row));
        // With its first row scrolled out of sight, what is left of it starts at the top.
        const first = from >= 0 ? from : to >= 0 ? 0 : said.findIndex((row) => skip.any.test(row));
        if (first >= 0) {
          let last = to >= first ? to : said.findLastIndex((row) => skip.any.test(row));
          if (said[last + 1] !== undefined && !said[last + 1].trim()) last++;
          rows = [...rows.slice(0, first), ...rows.slice(last + 1)];
        }
      }
      // A tall pane is seen through its place as through a window on its last rows.
      while (rows.length > pane.rows && !plain(rows.at(-1)).trim()) rows.pop();
      pane.all = rows;
      const shown = rows.slice(-pane.rows);
      // Fewer rows than the pane has: the input box stays at the bottom, as it is drawn.
      pane.kept = [...Array(Math.max(0, pane.rows - shown.length)).fill(""), ...shown];
      return pane.kept;
    } catch {
      // The pane closed between two looks. Its place keeps the answer it gave, greyed, and says so.
      Object.assign(pane, { block: null, note: pane.after ?? pane.note, kept: answered(pane.all ?? [], pane.rows) });
      return pane.kept;
    }
  }

  caption() {
    const row = this.steps.map((name, i) => `${i + 1 === this.step ? LIT : i + 1 < this.step ? DONE : LATER}${i + 1} ${name}${RESET}`).join(`${LATER}  →  ${RESET}`);
    return ["", "  " + row];
  }

  /** One look at every pane, and one frame if anything changed. */
  snap() {
    const drawn = this.columns.map((column) => column.map((pane) => ({ ...pane, lines: this.look(pane), active: this.panes.indexOf(pane) === this.active })));
    const rows = frame(drawn, this.caption(), this.dots);
    const said = rows.map(plain).join("\n");
    for (const [word, what] of this.stage.never) {
      if (!said.includes(word)) continue;
      const row = rows.findIndex((one) => plain(one).includes(word));
      throw new Error(`A frame holds ${what}, in row ${row + 1}. Nothing was written.`);
    }
    for (const pattern of NEVER) if (pattern.test(said)) throw new Error(`A frame holds what a clip never shows (${pattern.source}). Nothing was written.`);
    this.texts = drawn.flat().map((pane) => pane.lines.map(plain).join("\n"));
    this.cast.add(rows);
  }

  start() {
    this.running = true;
    this.loop = (async () => {
      try {
        while (this.running) {
          this.snap();
          await delay(1000 / this.perSecond);
        }
      } finally {
        // Also when a look fails: whoever waits on the film then hears why, and not a time limit of their own.
        this.running = false;
      }
    })();
    // A take that fails says so where the clip waits for it, not as a rejection nobody holds.
    this.loop.catch(() => {});
  }

  /** Lights a step and the pane the eye should be on. */
  at(step, active = this.active) {
    Object.assign(this, { step, active });
  }

  /** Waits until pane `i`, as it was last drawn, passes `test`. Fails when the filming has. */
  async until(i, test, { within = 120_000, what = "the pane" } = {}) {
    const end = Date.now() + within;
    await this.alive();
    while (!test(this.texts[i] ?? "")) {
      await this.alive();
      if (Date.now() > end) throw new Error(`Waited ${within / 1000}s for ${what}. It shows:\n${this.texts[i]}`);
      await Promise.race([delay(120), this.loop]);
    }
  }

  /** Fails with what stopped the filming, when it has stopped. For a clip's own waits. */
  async alive() {
    if (!this.running) await this.loop;
    if (!this.running) throw new Error("The filming has stopped.");
  }

  /** Gives the picture that is on now `seconds` more: for a row that is gone again in a moment. */
  linger(seconds) {
    this.cast.at += seconds;
  }

  /** Lets the picture stand for a while, in film time. */
  async rest(seconds) {
    await delay(seconds * 1000);
  }

  async stop(hold = 3.5) {
    // A look that failed since the last wait is heard here.
    await this.alive();
    this.running = false;
    await this.loop;
    this.snap();
    this.cast.hold(hold);
  }
}
