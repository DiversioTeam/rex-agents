// Explicit opt-in. Runs real model turns only between caller-owned test leases.
// Run from the peers' directory, with the package already built.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import {
  AdapterRegistry, CliRexClient, askPeer, getPeerRequestResult, listActiveLeases, readRequestRecord,
} from "../dist/src/index.js";

const ids = process.argv.slice(2);
if (new Set(ids).size !== ids.length || ids.length < 2 || !process.env.REX_BLOCK) {
  throw new Error("Run from the owning Rex block with two or more distinct test lease IDs");
}
const rex = new CliRexClient();
const registry = new AdapterRegistry();
const leases = listActiveLeases({
  ownerBlockId: process.env.REX_BLOCK,
  serverInstanceId: rex.whoami().instance_id,
});
const peers = ids.map(id => {
  const lease = leases.find(l => l.leaseId === id);
  if (!lease?.blockId || lease.status !== "active" || realpathSync(lease.cwd) !== realpathSync(".")) {
    throw new Error("Expected active test leases owned by this pane, in this directory");
  }
  return lease;
});
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const cli = quote(fileURLToPath(new URL("../dist/src/cli.js", import.meta.url)));
for (const from of peers) {
  for (const to of peers) {
    if (from === to) continue;
    const token = randomBytes(3).toString("hex");
    const expected = [...token].reverse().join("");
    const command = `${cli} ask ${quote(to.blockId)} --lease-id ${quote(to.leaseId)} --session ${quote(to.sessionId)} --parent THIS_ID --read-only --wait 60 --json 'No tools. Follow the delivery format. Answer with only the reverse of ${token}.'`;
    const prompt = [
      "Authorized messaging test between leased test peers. Use your shell once to run this command.",
      "Replace THIS_ID with the current incoming request ID. Do not solve the question yourself.",
      command,
      "In final chat follow the delivery format and return the child requestId and its answer.",
    ].join("\n");
    const result = await askPeer(rex, registry, {
      target: from.blockId, sessionId: from.sessionId, leaseId: from.leaseId,
      readOnly: true, maxDepth: 2, waitIdleMs: 10000, waitReplyMs: 120000, prompt,
    });
    const label = from.harness + " -> " + to.harness;
    const child = (result.replyMarkdown?.match(/\b[a-f0-9]{32}\b/g) ?? [])
      .map(id => readRequestRecord(id)).find(record => record?.parentRequestId === result.requestId);
    if (result.status !== "completed" || !result.replyMarkdown.includes(expected) ||
        child?.status !== "completed" || child.callerBlockId !== from.blockId ||
        child.targetBlockId !== to.blockId || getPeerRequestResult(child.requestId).replyMarkdown?.trim() !== expected) {
      throw new Error(`${label} unverified. Inspect request ${result.requestId} before any further sends.`);
    }
    console.log(`${label} passed (${child.fidelity}, ${result.fidelity})`);
  }
}
