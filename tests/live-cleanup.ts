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
  let verified = false;
  try {
    ops.closeOwned();
    const blocks = ops.blocks();
    verified = true;
    if (blocks.length !== 1 || blocks[0] !== ops.anchor) {
      throw new Error("Unexpected panes remain. Preserving the session.");
    }
    ops.killSession();
    closed = true;
  } finally {
    // A private sentinel can stop just the anchor even when Rex is unreachable.
    if (!closed) ops.stopAnchor();
    if (verified) ops.removeState();
  }
}

export function newAnswer(before: string, after: string, expected: string): boolean {
  const count = (screen: string) => screen.split(/\r?\n/).filter((row) =>
    row.trim().replace(/^[•│┃>]+\s*/, "").replace(/\s*[│┃]+$/, "") === expected).length;
  return count(after) > count(before);
}
