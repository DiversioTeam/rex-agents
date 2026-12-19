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
    if (/^[❯›>]/.test(editor)) return { text: editor.slice(1).trim(), outside };
  }
  const offset = [...lines].reverse().findIndex((line) => /^\s*(?:❯|›|(?:ask|architect|code)?>)(?:\s|$)/i.test(line));
  if (offset < 0) return { text: screen.trim(), outside: screen };
  const text = lines.slice(-1 - offset).join("\n").trim().replace(/^(?:❯|›|(?:ask|architect|code)?>)\s*/i, "");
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

  // Some editors wrap text or scroll its start out of view. Only accept a
  // clipped suffix with a scroll indicator and the request-specific end marker.
  const visible = editor.replace(/^↑ \d+ more lines?\s*/, "").replace(/ +↑$/m, "").replace(/\s/g, "");
  const expected = text.replace(/\s/g, "");
  if (visible === expected) return true;
  const marker = text.match(/--- END PEER QUESTION \| request_id=[a-f0-9]+ ---$/)?.[0];
  return Boolean(marker && editor.includes("↑") && visible.endsWith(marker.replace(/\s/g, "")) &&
    expected.endsWith(visible));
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
