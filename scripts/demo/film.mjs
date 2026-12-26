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

/** IDs that rex-agents and Rex print. They are drawn as dots: there, and unread. */
export const IDS = [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, /\b[0-9a-f]{12,}\b/i];

/** What a clip may never show, whatever machine it is recorded on. The stage adds that machine's own words. */
export const NEVER = [/[\w.+-]+@(?!example\.com\b)[\w-]+\.[a-z]{2,}/i, /\/(home|Users)\/[^\s/]+/, /\b(sk|pk|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{12,}/];

export class Film {
  /** `panes` is [{ block, title, note }]. Every pane is `cols` wide and `rows` high. `steps` is the row of steps. */
  constructor(stage, { panes, cols = 46, rows = 20, steps = [], perSecond = 8, idle = 1.2 }) {
    Object.assign(this, { stage, panes, cols, rows, steps, perSecond, step: 0, active: 0, running: false, texts: [] });
    this.cast = new Cast(panes.length * (cols + 2) + panes.length - 1, rows + 4, { idle });
    for (const pane of panes) stage.resize(pane.block, cols, rows);
  }

  caption() {
    const row = this.steps.map((name, i) => `${i + 1 === this.step ? LIT : i + 1 < this.step ? DONE : LATER}${i + 1} ${name}${RESET}`).join(`${LATER}  →  ${RESET}`);
    return ["", "  " + row];
  }

  /** One look at every pane, and one frame if anything changed. */
  snap() {
    const drawn = this.panes.map((pane, i) => ({ ...pane, cols: this.cols, rows: this.rows, active: i === this.active,
      lines: screen(this.stage.capture(pane.block), this.rows) }));
    const rows = frame(drawn, this.caption(), IDS);
    const said = rows.map(plain).join("\n");
    for (const [word, what] of this.stage.never) {
      if (!said.includes(word)) continue;
      const row = rows.findIndex((one) => plain(one).includes(word));
      throw new Error(`A frame holds ${what}, in row ${row + 1}. Nothing was written.`);
    }
    for (const pattern of NEVER) if (pattern.test(said)) throw new Error(`A frame holds what a clip never shows (${pattern.source}). Nothing was written.`);
    this.texts = drawn.map((pane) => pane.lines.map(plain).join("\n"));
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
