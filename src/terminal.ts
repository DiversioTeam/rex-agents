// Keep shell examples copyable. Only reflow human descriptions and field lists.
// Pipes have no terminal width, so existing line-oriented consumers stay intact.
export function terminalText(text: string, width = process.stdout.columns): string {
  if (!width || width < 30) return text;
  return text.split("\n").map(line => {
    if (/^  (?:rex-agents |printf )/.test(line)) return line;
    const columns = /^  (\S.*?)(?: {2,})(\S.*)$/.exec(line);
    if (line.length <= width && (!columns || width >= 70)) return line;
    const rows: string[] = [];
    let indent = "";
    let current = "";
    if (columns) {
      const label = columns[1]!;
      if (width < 70) {
        rows.push("  " + label);
        current = indent = "    ";
      } else {
        current = line.slice(0, line.length - columns[2]!.length);
        indent = " ".repeat(current.length);
      }
      line = columns[2]!;
    }
    for (const word of line.trim().split(/ +/)) {
      if (current.trim() && current.length + 1 + word.length > width) {
        rows.push(current);
        current = indent;
      }
      current += (current.endsWith(" ") || !current ? "" : " ") + word;
    }
    rows.push(current);
    return rows.join("\n");
  }).join("\n");
}

export function terminalFields(header: string, fields: string[], width = process.stdout.columns): string {
  const full = [header, ...fields].join(" | ");
  if (!width || width < 30 || full.length <= width) return full;
  const rows = [terminalText(header, width)];
  let row = "";
  for (const field of fields) {
    if (row && row.length + 2 + field.length > width) {
      rows.push(row);
      row = "";
    }
    if (field.length + 2 > width) {
      const split = field.indexOf("=");
      rows.push("  " + field.slice(0, split + 1));
      let value = field.slice(split + 1);
      while (value.length > width - 4) {
        const limit = width - 4;
        const stop = Math.max(value.lastIndexOf(",", limit - 1), value.lastIndexOf("-", limit - 1));
        const end = stop > 1 ? stop + 1 : limit;
        rows.push("    " + value.slice(0, end));
        value = value.slice(end);
      }
      rows.push("    " + value);
    } else row += "  " + field;
  }
  if (row) rows.push(row);
  return rows.join("\n");
}
