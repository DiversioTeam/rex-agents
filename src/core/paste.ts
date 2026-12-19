import { setTimeout as delay } from "node:timers/promises";

// Use only the current editor. A previous turn or a paste badge in scrollback
// must never authorize Enter. Pi has a ruled editor without a prompt glyph.
export function readComposer(screen: string, harness: string): { text: string; outside: string } {
  const lines = screen.trimEnd().split(/\r?\n/);
  const rules = lines.flatMap((line, i) => /^\s*─{5,}\s*$/.test(line) ? [i] : []);
  const top = rules.at(-2);
  const bottom = rules.at(-1);
  if (top !== undefined && bottom !== undefined) {
    const editor = lines.slice(top + 1, bottom).join("\n").trim();
    const outside = [...lines.slice(0, top + 1), ...lines.slice(bottom)].join("\n");
    if (harness === "pi") return { text: editor, outside };
    if (/^[❯›>]/.test(editor)) return { text: editor.replace(/^[❯›>][ \u00a0]?/, ""), outside };
  }
  const offset = [...lines].reverse().findIndex((line) => /^\s*(?:❯|›|(?:ask|architect|code)?>)(?:\s|$)/i.test(line));
  if (offset < 0) return { text: screen.trim(), outside: screen };
  const text = lines.slice(-1 - offset).join("\n").trim().replace(/^(?:❯|›|(?:ask|architect|code)?>)[ \u00a0]?/i, "");
  return { text, outside: screen };
}

function matchesPaste(editor: string, text: string, harness: string): boolean {
  // A collapsed bracketed paste appears as one chip. Match the entire editor
  // and verify the count, including the harness-specific treatment of newlines.
  const badge = editor.match(/^\[Pasted text #\d+ \+(\d+) lines?\]$/);
  if (badge && (harness === "claude" || harness === "agy")) {
    // Claude counts line breaks. Antigravity and Pi count logical lines.
    return Number(badge[1]) === text.split("\n").length - (harness === "claude" ? 1 : 0);
  }
  const pi = editor.match(/^\[paste #\d+ \+(\d+) lines\]$/);
  if (harness === "pi" && pi) return Number(pi[1]) === text.split("\n").length;
  const count = harness === "codex"
    ? editor.match(/^\[Pasted Content (\d+) chars\]$/)
    : harness === "agy" && editor.match(/^\[Pasted text #\d+ (\d+) chars\]$/);
  if (count) return Number(count[1]) === [...text].length;

  const expected = text.replace(/\r\n/g, "\n");
  if (editor === expected) return true;
  if (harness !== "codex" && harness !== "agy") return false;

  // These editors indent continuation rows by two columns. Match from
  // the end so a clipped first row cannot hide edits in the visible suffix.
  const rows = editor.split("\n");
  const clipped = harness === "agy" ? /^↑ \d+ more lines?$/.test(rows[0]!) : / +↑$/.test(rows[0]!);
  if (clipped) {
    if (harness === "agy") rows.shift();
    else rows[0] = rows[0]!.replace(/ +↑$/, "");
  }
  let end = expected.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const gutter = i > 0 || (clipped && harness === "agy");
    if (gutter && row && !row.startsWith("  ")) return false;
    const content = gutter ? row.slice(2) : row;
    if (!expected.endsWith(content, end)) return false;
    end -= content.length;
    if (i === 0) break;
    // A real line boundary consumes one newline. A soft wrap breaks a
    // word or consumes one separating space. Never collapse blank rows.
    if (expected[end - 1] === "\n") end--;
    else if (!content || !rows[i - 1]) return false;
    else if (expected[end - 1] === " ") end--;
  }
  if (!clipped) return end === 0;
  const marker = expected.match(/--- END PEER QUESTION \| request_id=[a-f0-9]+ ---$/)?.[0];
  return Boolean(marker && end <= expected.length - marker.length);
}

export async function confirmPaste(opts: {
  harness: string;
  text: string;
  before: string;
  capture: () => string;
  recheck: () => string;
  timeoutMs?: number;
}): Promise<void> {
  const before = readComposer(opts.before, opts.harness).text;
  const deadline = Date.now() + (opts.timeoutMs ?? 2000);
  do {
    const editor = readComposer(opts.capture(), opts.harness).text;
    if (editor !== before && matchesPaste(editor, opts.text, opts.harness)) {
      // Check live identity, scope, OSC and dialogs again, with a final capture
      // after those probes. A user edit in the meantime cancels submission.
      if (readComposer(opts.recheck(), opts.harness).text !== editor) {
        throw new Error("Composer changed after paste");
      }
      return;
    }
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error("Could not verify the complete paste in the composer");
}
