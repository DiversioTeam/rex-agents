import type { ComposerSnapshot } from "../adapters/types.js";
import { piEditorFrame } from "../adapters/helpers.js";
import { setTimeout as delay } from "node:timers/promises";

// Use only the current editor. A previous turn or a paste badge in scrollback
// must never authorize Enter. Pi has a ruled editor without a prompt glyph.
export function readComposer(screen: string, harness: string, footer?: readonly string[]): { text: string; outside: string; piScroll?: string; claudeScroll?: string } {
  const lines = screen.trimEnd().split(/\r?\n/);
  const glyph = harness === "claude" ? /^❯/ : harness === "codex" ? /^›/
    : harness === "agy" ? /^>/ : /^(?:ask|architect|code|aider)?>/i;
  const stripPrompt = (line: string) => line.replace(glyph, "").replace(/^[ \u00a0]/, "");
  // Use the actual frame width and prompt column. Quoted Markdown and
  // horizontal rules in the text can look like a new prompt or a border.
  if (harness === "pi") {
    const frame = piEditorFrame(lines);
    if (frame?.hiddenBelow) return { text: "", outside: screen };
    if (!frame) return { text: screen.trim(), outside: screen };
    const { top, bottom, piScroll } = frame;
    return {
      text: lines.slice(top + 1, bottom).join("\n"), piScroll,
      outside: [...lines.slice(0, top + 1), "", ...lines.slice(bottom)].join("\n"),
    };
  }
  if (harness === "codex") {
    // Wide layouts omit rules. Then only a folded paste can be told from what is around it: nothing may
    // follow it but an empty row and the status lines that were there before.
    const chip = lines.map((line) => glyph.test(line)).lastIndexOf(true);
    if (chip >= 0 && /^› \[Pasted Content \d+ chars\]$/.test(lines[chip]!)) {
      const below = lines.slice(chip + 1);
      if (!below.length || (!below[0] && isFooter(below.slice(1), footer))) {
        return { text: stripPrompt(lines[chip]!), outside: [...lines.slice(0, chip), ...below].join("\n") };
      }
    }
  }
  const bottom = lines.map((line) => /^─{5,}$/.test(line)).lastIndexOf(true);
  const newerPrompt = lines.slice(bottom + 1).some(line => glyph.test(line));
  if (harness === "claude" && bottom > 0 && !newerPrompt) {
    // A draft with more rows than Claude Code's box shows: the top rule says how many stand above, and the
    // first row shown is not the prompt's. The nearest rule of the box's own width decides which it is.
    const wide = [...lines[bottom]!].length;
    for (let top = bottom - 1; top >= 0; top--) {
      const rule = lines[top]!;
      if (rule === lines[bottom]) break;
      if (!/^─+ ↑ \d+ more ─+$/.test(rule) || [...rule].length !== wide) continue;
      return {
        text: lines.slice(top + 1, bottom).join("\n"), claudeScroll: rule,
        outside: [...lines.slice(0, top + 1), ...lines.slice(bottom)].join("\n"),
      };
    }
  }
  for (let top = bottom - 2; !newerPrompt && top >= 0; top--) {
    if (lines[top] !== lines[bottom] || !glyph.test(lines[top + 1]!)) continue;
    const rows = lines.slice(top + 1, bottom);
    rows[0] = stripPrompt(rows[0]!);
    return {
      text: rows.join("\n"),
      outside: [...lines.slice(0, top + 1), ...lines.slice(bottom)].join("\n"),
    };
  }
  // A Codex session in which nothing was said yet has no rules around its input box, and draws drifting dots in
  // the cells the box leaves empty: blanks and braille marks after the text of a row, and whole rows of them.
  // Under the box, after an empty row, stand its status lines. Only the ones that stood under the empty box
  // before count as that: anything else there is a row of the box.
  const bare = (line: string) => line.replace(/[ \u00a0\u2800-\u28ff]+$/, "");
  const shown = harness === "codex" ? lines.map(bare) : lines;
  let end = shown.length;
  if (harness === "codex") {
    while (end > 0 && !shown[end - 1]) end--;
    const gap = shown.lastIndexOf("", end - 1);
    if (gap > 0 && isFooter(shown.slice(gap + 1, end), footer?.map(bare))) {
      end = gap;
      while (end > 0 && !shown[end - 1]) end--;
    }
  }
  for (let i = end - 1; i >= 0; i--) {
    if (glyph.test(shown[i]!)) {
      const rows = shown.slice(i, end);
      rows[0] = stripPrompt(rows[0]!);
      return { text: rows.join("\n"), outside: screen };
    }
  }
  return { text: screen.trim(), outside: screen };
}

/**
 * The status lines below Codex's empty editor. Only its own words in the editor prove that it is empty: below a bare
 * prompt a draft that starts with an empty line looks like status lines. Dots move there in 0.180.
 */
export function codexFooter(screen: string): string[] {
  const lines = screen.trimEnd().split(/\r?\n/);
  const prompt = lines.map((line) => line.startsWith("›")).lastIndexOf(true);
  if (prompt < 0 || !CODEX_EMPTY.test(withoutDots(lines[prompt]!))) return [];
  const below = lines.slice(prompt + 1);
  return below.slice(below.map((line) => !withoutDots(line).trim()).lastIndexOf(true) + 1);
}

const SHORTCUTS = /^\s+(?:← for agents(?: · \? for shortcuts)?|\? for shortcuts)\s*$/;
export const CODEX_EMPTY = /^\s*›\s*Ask Codex to do anything\s*$/i;
export const withoutDots = (line: string): string => line.replace(/[\u2800-\u28ff]/g, " ");

/**
 * The same lines in the same order. Codex takes the shortcuts out of the last one, or that line away, once there
 * is text. What is gone from the last one must be the shortcuts and nothing else: a row that lost its model or
 * its warnings is another row.
 */
function isFooter(rows: readonly string[], known: readonly string[] = []): boolean {
  const last = known.at(-1);
  if (last === undefined) return false;
  if (rows.length === known.length - 1) return SHORTCUTS.test(last) && rows.every((row, i) => row === known[i]);
  const withoutShortcuts = (row: string): boolean => {
    const kept = row.trimStart();
    return kept.length > 0 && row.length === last.length && last.endsWith(kept) && SHORTCUTS.test(last.slice(0, last.length - kept.length));
  };
  return rows.length === known.length && rows.every((row, i) => row === known[i] || (i === rows.length - 1 && withoutShortcuts(row)));
}

function matchesPaste(editor: string, text: string, harness: string, piScroll?: string, claudeScroll?: string): boolean {
  // A collapsed bracketed paste appears as one chip. Match the entire editor
  // and verify the count, including the harness-specific treatment of newlines.
  const openCode = editor.match(/^\[Pasted ~(\d+) lines\]$/);
  if (harness === "opencode" && openCode) return Number(openCode[1]) === text.split("\n").length;
  const badge = editor.match(/^\[Pasted text #\d+ \+(\d+) lines?\]$/);
  if (badge && (harness === "claude" || harness === "agy")) {
    // Claude counts line breaks. Antigravity and Pi count logical lines.
    return Number(badge[1]) === text.split("\n").length - (harness === "claude" ? 1 : 0);
  }
  const pi = editor.match(/^\[paste #\d+ \+(\d+) lines\]$/);
  if (harness === "pi" && pi) return Number(pi[1]) === text.split("\n").length;
  // Pi counts UTF-16 units, while Codex and Antigravity count code points.
  const piChars = editor.match(/^\[paste #\d+ (\d+) chars\]$/);
  if (harness === "pi" && piChars) return Number(piChars[1]) === text.length;
  const count = harness === "codex"
    ? editor.match(/^\[Pasted Content (\d+) chars\]$/)
    : harness === "agy" && editor.match(/^\[Pasted text #\d+ (\d+) chars\]$/);
  if (count) return Number(count[1]) === [...text].length;

  const expected = text.replace(/\r\n/g, "\n");
  if (editor === expected) return true;
  const hasGutter = harness === "codex" || harness === "agy" || harness === "claude";

  // Codex, Antigravity and Claude Code indent continuation rows by two columns. Match from
  // the end so a clipped first row cannot hide edits in the visible suffix.
  const rows = editor.split("\n");
  const claudeAbove = harness === "claude" && claudeScroll ? Number(claudeScroll.match(/↑ (\d+) more/)?.[1] ?? 0) : 0;
  const agyScroll = harness === "agy" && /^↑ \d+ more lines?$/.test(rows[0]!);
  // Codex puts the mark that more stands above in the last column, right after the text when the row is full.
  const codexScroll = harness === "codex" && / *↑$/.test(rows[0]!);
  // A row that fills the box to its edge is followed by an empty one that nobody typed.
  const edge = harness === "codex" ? Math.max(...rows.map((row) => [...row].length)) : 0;
  if (agyScroll) rows.shift();
  if (codexScroll) rows[0] = rows[0]!.replace(/ *↑$/, "");
  let end = expected.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const gutter = hasGutter && (i > 0 || agyScroll || claudeAbove > 0);
    if (gutter && row && !row.startsWith("  ")) return false;
    const content = gutter ? row.slice(2) : row;
    if (!expected.endsWith(content, end)) return false;
    end -= content.length;
    if (i === 0) break;
    // A real line boundary consumes one newline. A soft wrap breaks a
    // word or consumes one separating space. Never collapse blank rows.
    if (expected[end - 1] === "\n") end--;
    else if (!content && edge >= 40 && [...rows[i - 1]!].length >= edge - 1) continue;
    else if (!content || !rows[i - 1]) return false;
    else if (expected[end - 1] === " ") end--;
  }
  if (!agyScroll && !codexScroll && !piScroll && !claudeAbove) return end === 0;
  const marker = expected.match(/--- END PEER QUESTION \| request_id=[a-f0-9]+ ---$/)?.[0];
  if (marker && end <= expected.length - marker.length) return true;
  if (!claudeAbove || end <= 0) return false;
  // Claude Code says how many rows stand above its box. They are the start of this text, and nothing more,
  // when they are as many as that start needs at the box's width: a wrap moves a word down, so somewhat more
  // than the fewest, never fewer. The rows shown must be a real part of the text, not its last word.
  const wide = Math.max(1, [...claudeScroll!].length - 2);
  const least = expected.slice(0, end).split("\n").reduce((n, line) => n + Math.max(1, Math.ceil([...line].length / wide)), 0);
  const shown = expected.length - end;
  return shown >= Math.min(40, Math.ceil(expected.length / 4)) && claudeAbove >= least && claudeAbove <= least + Math.ceil(least / 2) + 1;
}

export async function confirmPaste(opts: {
  harness: string;
  text: string;
  before: string;
  capture: () => string;
  recheck: () => string;
  timeoutMs?: number;
  parseComposer?: (screen: string) => ComposerSnapshot;
}): Promise<void> {
  const footer = opts.harness === "codex" ? codexFooter(opts.before) : undefined;
  const parse = opts.parseComposer ?? ((screen: string) => readComposer(screen, opts.harness, footer));
  const before = parse(opts.before).text;
  const deadline = Date.now() + (opts.timeoutMs ?? 2000);
  do {
    const { text: editor, piScroll, claudeScroll } = parse(opts.capture());
    if (editor !== before && matchesPaste(editor, opts.text, opts.harness, piScroll, claudeScroll)) {
      // Check live identity, scope, OSC and dialogs again, with a final capture
      // after those probes. A user edit in the meantime cancels submission.
      const final = parse(opts.recheck());
      if (final.text !== editor || final.piScroll !== piScroll || final.claudeScroll !== claudeScroll) {
        throw new Error("Composer changed after paste");
      }
      return;
    }
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error("Could not verify the complete paste in the composer");
}
