/**
 * A harness draws in its input box what the person might say next, in faint letters, and takes it away at the
 * first key. On a screen read as plain text that looks like something typed and not sent: a pane with a
 * suggestion in it would never be quiet, and nothing could be said to it.
 *
 * Whether letters are faint is in the terminal's own output. Letters a person typed are never faint.
 */

import type { RexClient } from "../rex/client.js";

const CONTROL = /^\x1b\[[0-9;:?]*[A-Za-z]|^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|^\x1b[()][A-Za-z0-9]/;

function plain(line: string): string {
  let out = "";
  for (let at = 0; at < line.length; ) {
    if (line[at] === "\x1b") {
      const control = CONTROL.exec(line.slice(at));
      at += control ? control[0].length : 1;
      continue;
    }
    out += line[at++];
  }
  return out;
}

/** Whether what stands in the input box, in the terminal's own output, is there and is all faint. */
export function faintComposer(vt: string): boolean {
  const lines = vt.slice(-12_000).split(/\r?\n/);
  // The input box is the last line that starts with the prompt's mark.
  let first = -1;
  for (let at = lines.length - 1; at >= 0; at--) {
    if (/^\s*[❯›](?:\s|\u00a0|$)/.test(plain(lines[at]!))) {
      first = at;
      break;
    }
  }
  if (first < 0) return false;
  let faint = false;
  let letters = 0;
  for (let at = first; at < lines.length; at++) {
    const raw = lines[at]!;
    // The box ends at the rule under it. A box of many lines is something a person wrote.
    if (at > first && /^\s*[─━]{8,}/.test(plain(raw))) break;
    if (at > first + 4) return false;
    let past = at > first;
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === "\x1b") {
        const style = /^\x1b\[([0-9;:]*)m/.exec(raw.slice(k));
        if (style) {
          // Split at ";" only. What stands after a ":" belongs to the number before it: a colour written as
          // 38:2::r:g:b, an underline written as 4:2. Such a group is none of the styles asked for below.
          const said = (style[1] || "0").split(";");
          for (let n = 0; n < said.length; n++) {
            const one = said[n]!;
            // A colour brings its own numbers along, and those are not styles.
            if (one === "38" || one === "48" || one === "58") {
              n += said[n + 1] === "2" ? 4 : said[n + 1] === "5" ? 2 : 0;
            } else if (one === "2") faint = true;
            else if (one === "0" || one === "" || one === "22") faint = false;
          }
          k += style[0].length;
          continue;
        }
        const control = CONTROL.exec(raw.slice(k));
        k += control ? control[0].length : 1;
        continue;
      }
      const letter = raw[k++]!;
      if (!past) {
        if (letter === "❯" || letter === "›") past = true;
        continue;
      }
      if (/[\s\u00a0]/.test(letter)) continue;
      if (!faint) return false;
      letters++;
    }
  }
  return letters > 0;
}

/** Whether the input box of that pane holds only a suggestion the harness drew there itself. */
export function onlySuggested(rex: RexClient, blockId: string): boolean {
  if (!rex.captureBlockStyled) return false;
  try {
    return faintComposer(rex.captureBlockStyled(blockId));
  } catch {
    return false;
  }
}
