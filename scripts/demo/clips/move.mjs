// Clip 4: one account is nearly used up. The person says so, Claude Code moves its own conversation to the
// other account, and it goes on there in a new tab. Two real sign-ins, one real conversation. Record it
// starting on the account that has little left (--first-claude), so what the tools say fits the story.
import { setTimeout as delay } from "node:timers/promises";
import { Film } from "../film.mjs";

export const name = "move";
export const fixture = "payments-api";
/** What this project's CLAUDE.md says about accounts. The README shows the same lines. */
export const notes = `
## Accounts

There are two accounts on this machine, \`work\` and \`personal\`. \`rex-agents account options\` says which are ready.

When the person asks to carry on on the other account, move this conversation yourself, say so in one line and end your turn:
\`rex-agents account move --self personal --then "what to do first over there, in a sentence or two"\`
The conversation goes on in a new tab on that account.
`;
export const says = "This account is nearly used up. Carry on on my personal account.";

// Claude Code cannot carry its earlier thinking to an account in another organisation, and says so in a
// dozen rows in the new tab. The clip leaves that notice out; the README says it in a sentence.
const THINKING = {
  from: /Claude's earlier thinking was/, to: /preserved-thinking/,
  any: /earlier thinking was|signed in to|another organization|can't use it now|It isn't deleted|that organization to use|next responses may be|slower and use more tokens|reread this session|generate new thinking|See docs for|platform\.claude\.com/,
};
// How much of a plan is used is the account's own business. Claude Code says it when little is left.
const USED = /(?<=You've used )\d+(?=%)/;

export async function record(stage) {
  // Before the camera runs, as a person set their machine up once: two named accounts, and their word, typed
  // at a terminal, that agents may move their own work to the second.
  stage.rexAgents("account", "add", "work", "--usual", "--label", "Work");
  stage.account("personal", "Personal");
  const terminal = stage.shell();
  await delay(800);
  stage.send(terminal.block, "rex-agents account takeover personal on");
  stage.key(terminal.block, "enter");
  await stage.until(terminal.block, (text) => /Type the account's name/.test(text), { what: "the question about taking over" });
  stage.send(terminal.block, "personal");
  stage.key(terminal.block, "enter");
  await stage.until(terminal.block, (text) => /may now move their own work/.test(text), { what: "take-over to be allowed" });

  const dev = await stage.agent("claude", "@dev", ["--model", "sonnet"]);
  const film = new Film(stage, {
    panes: [{ block: dev.block, title: "Claude Code", note: "work account" }, { title: "Claude Code", note: "personal account", skip: THINKING }],
    steps: ["you ask", "Claude runs rex-agents", "a new tab, other account", "it carries on"],
    dots: [USED],
  });
  await stage.said(dev.block, "Show me the retry loop in src/charge.js, nothing else.");
  await stage.said(dev.block, "Run the tests and tell me in two lines what fails.");
  if (/Claude Code v\d/.test(stage.capture(dev.block, "text").split("\n").slice(-film.rows).join("\n"))) throw new Error("Claude Code's greeting is still on screen. Give it one more thing to say before the camera runs.");

  // The first step is lit from the first picture on.
  film.at(1, 0);
  film.start();
  try {
    await film.rest(0.5);
    await stage.type(dev.block, says);
    await film.rest(0.7);
    stage.key(dev.block, "enter");
    await film.until(0, (text) => /account move --self/.test(text), { what: "Claude to move itself" });
    film.at(2, 0);
    // The command is on the screen for a moment only. It is what the clip is about.
    film.linger(1.5);
    // The new tab is drawn from the moment the conversation is on its screen. What comes before is not shown:
    // its greeting and one question, both of which name the account.
    const end = Date.now() + 90_000;
    let moved;
    while (!moved) {
      if (!film.running) await film.loop;
      if (Date.now() > end) throw new Error(`Waited 240s for the new tab. Claude shows:\n${film.texts[0]}`);
      await delay(400);
      let listed = [];
      try {
        listed = JSON.parse(stage.rexAgents("list", "--json", "--session", stage.sid)).agents;
      } catch {
        continue;
      }
      const other = listed.find((agent) => agent.harness === "claude" && agent.blockId !== dev.block);
      if (!other) continue;
      film.panes[1].coming = other.blockId;
      const shown = stage.capture(other.blockId, "text").split("\n").slice(-film.panes[1].rows).join("\n");
      // Not its greeting, and not the question Claude Code asks about a conversation from another account,
      // which names the account and which rex-agents answers ("copy and continue").
      if (shown.trim() && !/Claude Code v\d|Welcome back|belongs to another account|Logged in as/.test(shown) && stage.struck(shown.replace(/Copied to\s+\S+/g, "")) === shown.replace(/Copied to\s+\S+/g, "")) moved = other.blockId;
    }
    film.show(1, moved);
    film.panes[0].note = "work account · old tab";
    film.panes[1].note = "personal account · new tab";
    film.at(3, 1);
    await film.until(1, (text) => /esc to interrupt/.test(text), { what: "the new tab to start on what it was told", within: 120_000 });
    await film.until(1, (text) => !/esc to interrupt/.test(text), { what: "the new tab to answer", within: 240_000 });
    film.at(4, 1);
    await film.rest(3);
    await film.stop();
  } catch (error) {
    film.running = false;
    const now = film.panes.map((pane) => {
      try {
        return pane.block ?? pane.coming ? stage.struck(stage.capture(pane.block ?? pane.coming, "text").trimEnd().split("\n").slice(-pane.rows - 14).join("\n")) : "";
      } catch {
        return "(closed)";
      }
    });
    try {
      error.message += `\n--- how the move went ---\n${stage.struck(stage.run("rex-agents", ["account", "move", "--status"], { env: { ...stage.env, REX_BLOCK: dev.block } }))}`;
    } catch (status) {
      error.message += `\n--- how the move went ---\n${stage.struck(String(status.stdout ?? "") + String(status.stderr ?? ""))}`;
    }
    if (process.env.DEMO_KEEP) {
      // For finding out why: what was to be typed, and the screen it was compared with, addresses struck out.
      const { readdirSync, readFileSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const moves = join(stage.env.REX_AGENTS_STATE_DIR, "moves");
      for (const one of readdirSync(moves)) if (one.endsWith(".untold.txt")) writeFileSync(join(process.env.DEMO_KEEP, "untold.txt"), readFileSync(join(moves, one), "utf8"));
      const tab = film.panes[1].block ?? film.panes[1].coming;
      if (tab) writeFileSync(join(process.env.DEMO_KEEP, "screen.txt"), stage.struck(stage.capture(tab, "text")));
    }
    error.message += `\n--- left ---\n${now[0]}\n--- right ---\n${now[1]}`;
    throw error;
  }
  return film;
}
