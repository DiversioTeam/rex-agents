// Draws live Rex panes side by side inside one terminal, so one recording shows cause in one pane and effect
// in the other. Rex has no client that draws inside a terminal: each pane is read with `rex capture --format=vt`
// (one line per row, with its colours) and cut to its width cell by cell.

const ESC = "\x1b";
const RESET = ESC + "[0m";

/** Columns one character takes: 0 for marks that join the one before, 2 for wide ones, else 1. */
export function width(char) {
  const c = char.codePointAt(0);
  if (c === 0x200d || (c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0x20d0 && c <= 0x20ff)) return 0;
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd)) return 2;
  return 1;
}

/**
 * One captured row as cells: what is drawn, how wide, and the colours in force. Only colour and weight are
 * kept. Cursor moves, links and titles in the row are dropped: the row is already where it belongs.
 */
export function cells(row) {
  const out = [];
  let style = "";
  for (let i = 0; i < row.length;) {
    if (row[i] === ESC && row[i + 1] === "[") {
      let j = i + 2;
      while (j < row.length && !/[@-~]/.test(row[j])) j++;
      const said = row.slice(i + 2, j);
      if (row[j] === "m") {
        style = said === "" || said === "0" ? "" : (/^0[;:]/.test(said) ? "" : style) + ESC + "[" + said + "m";
      } else if (row[j] === "C") {
        // Rex writes a run of untouched cells as a move to the right. They are blank, in no colour.
        for (let n = Number(said || 1); n > 0; n--) out.push({ text: " ", w: 1, style: "" });
      }
      i = j + 1;
    } else if (row[i] === ESC && row[i + 1] === "]") {
      let j = i + 2;
      while (j < row.length && row[j] !== "\x07" && !(row[j] === ESC && row[j + 1] === "\\")) j++;
      i = row[j] === "\x07" ? j + 1 : j + 2;
    } else if (row[i] === ESC) {
      i += 2;
    } else if (row[i] === "\r" || row[i] < " ") {
      i++;
    } else {
      const read = String.fromCodePoint(row.codePointAt(i));
      // A space that may not break is a space here: nothing is wrapped again.
      const char = read === "\u00a0" ? " " : read;
      const w = width(char);
      if (w === 0 && out.length > 0) out[out.length - 1].text += char;
      else if (w > 0) out.push({ text: char, w, style });
      i += read.length;
    }
  }
  return out;
}

/** The cells of a row with every match of `hide` drawn as dots of the same length: an ID is there, unread. */
export function dotted(row, hide = []) {
  const all = cells(row);
  const text = all.map((cell) => [...cell.text][0]).join("");
  for (const pattern of hide) {
    for (const found of text.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"))) {
      const from = [...text.slice(0, found.index)].length;
      for (let i = from; i < from + [...found[0]].length && i < all.length; i++) all[i] = { ...all[i], text: "·" };
    }
  }
  return all;
}

/** A row cut to exactly `cols` columns, with its colours, ending without any colour left on. */
export function fit(row, cols, hide = []) {
  let used = 0;
  let style = "";
  let out = "";
  for (const cell of dotted(row, hide)) {
    if (used + cell.w > cols) break;
    if (cell.style !== style) {
      out += RESET + cell.style;
      style = cell.style;
    }
    out += cell.text;
    used += cell.w;
  }
  return out + RESET + " ".repeat(cols - used);
}

/** What a row says, without colours. For checks, never for drawing. */
export const plain = (row) => cells(row).map((cell) => cell.text).join("");

/** The rows a pane shows now: the last `rows` of what `rex capture --format=vt` printed. */
export function screen(captured, rows) {
  const all = captured.replace(/\n$/, "").split("\n");
  const shown = all.slice(-rows);
  while (shown.length < rows) shown.push("");
  return shown;
}

const BORDER = ESC + "[38;2;74;85;104m";
const ACTIVE = ESC + "[38;2;103;219;213m";
const TITLE = ESC + "[1;38;2;240;246;255m";
const DIM = ESC + "[38;2;140;155;178m";

/**
 * One frame: the panes in a row, each in a box with its name on the top edge, and the caption rows under them.
 * `panes` is [{ title, note, cols, rows, lines, active }]; every box is `cols + 2` wide and `rows + 2` high.
 */
export function frame(panes, captions = [], hide = []) {
  const out = [];
  const edge = (pane) => (pane.active ? ACTIVE : BORDER);
  out.push(panes.map((pane) => {
    const name = ` ${pane.title} `;
    const note = pane.note ? ` ${pane.note} ` : "";
    const rest = Math.max(0, pane.cols - 2 - name.length - note.length);
    return `${edge(pane)}╭─${RESET}${pane.active ? TITLE : DIM}${name}${RESET}${edge(pane)}${"─".repeat(rest)}${RESET}${DIM}${note}${RESET}${edge(pane)}─╮${RESET}`;
  }).join(" "));
  const height = Math.max(...panes.map((pane) => pane.rows));
  for (let r = 0; r < height; r++) {
    out.push(panes.map((pane) => `${edge(pane)}│${RESET}${r < pane.rows ? fit(pane.lines[r] ?? "", pane.cols, hide) : " ".repeat(pane.cols)}${edge(pane)}│${RESET}`).join(" "));
  }
  out.push(panes.map((pane) => `${edge(pane)}╰${"─".repeat(pane.cols)}╯${RESET}`).join(" "));
  for (const caption of captions) out.push(caption);
  return out;
}

/** The whole frame as one write: from the top left, each row cleared to its end, nothing scrolled. */
export const paint = (rows) => ESC + "[H" + rows.map((row) => row + ESC + "[K").join("\r\n");
