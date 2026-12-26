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
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/i,
  // The row of periods that makes a short question long enough for Codex to fold it.
  /\.{8,}/,
  // Codex counts, at its foot, that it was started with an option: the recorder's doing, not the person's.
  { away: /\s*⚠ \d+ warnings? · f2 to view/ }];

/** What a clip may never show, whatever machine it is recorded on. The stage adds that machine's own words. */
export const NEVER = [/[\w.+-]+@(?!example\.com\b)[\w-]+\.[a-z]{2,}/i, /(?:block|session|window):[0-9a-f]/i, /\/(home|Users)\/[^\s/]+/, /\b(sk|pk|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{12,}/];

export class Film {
  /**
   * `panes` is a row of columns, each `cols` wide: one pane { block, title, note }, or several in a list, one
   * above the other, sharing the column's `rows`. A pane without a block is an empty place, until `show` puts
   * one there. `after` is its note once it has closed, `skip` a notice it does not show. `steps` is the row of steps under the picture.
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
    for (const pane of this.panes) if (pane.block) stage.resize(pane.block, pane.cols, pane.rows);
  }

  /** Puts a pane in place `i`, or with no block empties the place. */
  show(i, block, more = {}) {
    Object.assign(this.panes[i], { block, kept: undefined, ...more });
    if (block) this.stage.resize(block, this.panes[i].cols, this.panes[i].rows);
  }

  /** What place `i` shows, or nothing when its pane has closed. */
  look(pane) {
    if (!pane.block) return pane.kept ?? [];
    try {
      // The invented home is drawn as a home is written: `~`.
      let rows = this.stage.capture(pane.block).split(this.stage.home).join("~").replace(/\n$/, "").split("\n");
      // `skip`: a notice of the tool's own that the clip does not show, from its first row to its last. Its
      // rows are taken out and the rows above come down in their place. The README says what was left out.
      if (pane.skip) {
        const said = rows.map(plain);
        const to = said.findIndex((row) => pane.skip.to.test(row));
        const from = said.findIndex((row) => pane.skip.from.test(row));
        // With its first row scrolled out of sight, what is left of it starts at the top.
        const first = from >= 0 ? from : to >= 0 ? 0 : said.findIndex((row) => pane.skip.any.test(row));
        if (first >= 0) {
          let last = to >= first ? to : said.findLastIndex((row) => pane.skip.any.test(row));
          if (said[last + 1] !== undefined && !said[last + 1].trim()) last++;
          rows = [...rows.slice(0, first), ...rows.slice(last + 1)];
        }
      }
      const shown = rows.slice(-pane.rows);
      // Fewer rows than the pane has: the input box stays at the bottom, as it is drawn.
      pane.kept = [...Array(Math.max(0, pane.rows - shown.length)).fill(""), ...shown];
      return pane.kept;
    } catch {
      // The pane closed between two looks. Its place keeps the last screen it showed, greyed, and says so.
      Object.assign(pane, { block: null, note: pane.after ?? pane.note, kept: (pane.kept ?? []).map((row) => GREY + plain(row) + RESET) });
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
      while (this.running) {
        this.snap();
        await delay(1000 / this.perSecond);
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
    while (!test(this.texts[i] ?? "")) {
      if (!this.running) await this.loop;
      if (Date.now() > end) throw new Error(`Waited ${within / 1000}s for ${what}. It shows:\n${this.texts[i]}`);
      await Promise.race([delay(120), this.loop]);
    }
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
    this.running = false;
    await this.loop;
    this.snap();
    this.cast.hold(hold);
  }
}
