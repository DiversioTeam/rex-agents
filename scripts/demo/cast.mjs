// Writes an asciicast (version 2) from frames drawn by panes.mjs, without a terminal in between: what is in the
// file is exactly what was drawn. `asciinema play` replays it and `agg` turns it into a GIF.
import { writeFileSync } from "node:fs";
import { paint } from "./panes.mjs";

export class Cast {
  constructor(width, height, { idle = 1.2 } = {}) {
    Object.assign(this, { width, height, idle, events: [], last: "", at: 0, clock: null });
  }

  /** Adds a frame if it differs from the one before. Waits longer than `idle` seconds are cut to it. */
  add(rows, now = Date.now()) {
    const drawn = paint(rows);
    if (drawn === this.last) return false;
    if (this.clock !== null) this.at += Math.min((now - this.clock) / 1000, this.idle);
    this.clock = now;
    this.last = drawn;
    this.events.push([Number(this.at.toFixed(3)), "o", (this.events.length ? "" : "\x1b[?25l\x1b[2J") + drawn]);
    return true;
  }

  /** Holds the last frame for `seconds`, whatever the idle limit says. */
  hold(seconds) {
    this.at += seconds;
    this.clock = Date.now();
    this.events.push([Number(this.at.toFixed(3)), "o", ""]);
  }

  write(file) {
    const head = { version: 2, width: this.width, height: this.height };
    writeFileSync(file, [JSON.stringify(head), ...this.events.map((event) => JSON.stringify(event))].join("\n") + "\n");
  }
}
