export interface Cleanup {
  anchor: string;
  blocks: () => string[];
  closeOwned: () => void;
  killSession: () => void;
  stopAnchor: () => void;
  removeState: () => void;
}

export function cleanupLiveSession(ops: Cleanup): void {
  let closed = false;
  let foreign = false;
  try {
    ops.closeOwned();
    const blocks = ops.blocks();
    if (blocks.length !== 1 || blocks[0] !== ops.anchor) {
      foreign = true;
      throw new Error("Unexpected panes remain. Preserving the session.");
    }
    ops.killSession();
    closed = true;
  } finally {
    // A private sentinel can stop just the anchor even when Rex is unreachable.
    if (!closed) ops.stopAnchor();
    if (closed || foreign) ops.removeState();
  }
}

export function newAnswer(before: string, after: string, expected: string): boolean {
  const count = (screen: string) => screen.split(/\r?\n/).filter((row) =>
    row.trim().replace(/^[•│┃>]+\s*/, "").replace(/\s*[│┃]+$/, "") === expected).length;
  return count(after) > count(before);
}

const recovery = "Test lease cleanup failed. Inspect the private rex-live-* state directory.";

export function testBlockIds(list: () => unknown): string[] {
  try {
    const result = list();
    if (result && typeof result === "object" && !("error" in result) &&
        "blocks" in result && Array.isArray(result.blocks) && result.blocks.length &&
        result.blocks.every(b => typeof b?.block_id === "string" && b.block_id)) {
      return result.blocks.map(b => b.block_id);
    }
  } catch {
    // Keep transport errors out of test output.
  }
  throw new Error(recovery);
}

export function closeTestLeases(invoke: (args: string[]) => unknown, block?: string): void {
  // Never print a server diagnostic, pane content or the state path on failure.
  try {
    const result = invoke(["close", block ?? "--mine", "--include-needs-human"]);
    if (result && typeof result === "object" && !("error" in result) &&
        (!("ok" in result) || result.ok === true) && "closedBlocks" in result &&
        "alreadyClosedBlocks" in result && "skipped" in result) {
      const { closedBlocks, alreadyClosedBlocks, skipped } = result;
      const validIds = (v: unknown): v is string[] => Array.isArray(v) && v.every(id => typeof id === "string" && id);
      if (validIds(closedBlocks) && validIds(alreadyClosedBlocks) && Array.isArray(skipped) &&
          skipped.every(s => s && alreadyClosedBlocks.includes(s.blockId)) &&
          (!block || closedBlocks.includes(block) || alreadyClosedBlocks.includes(block))) return;
    }
  } catch {
    // The same hint applies to malformed JSON, timeouts and transport errors.
  }
  throw new Error(recovery);
}
