// Clip 2: a person asks their agent for a second opinion. Claude Code opens two fresh agents beside itself,
// both answer, both close, and Claude says what they agree on. All three are real.
import { setTimeout as delay } from "node:timers/promises";
import { Film, MAIL, PADDING } from "../film.mjs";

export const name = "fanout";
export const fixture = "payments-api";
/** What this project's CLAUDE.md says about a second opinion. The README shows the same lines. */
export const notes = `
## A second opinion

For a second opinion, ask two fresh agents at once. They open beside you, answer and close:
\`rex-agents fanout --harnesses claude,codex --read-only "your question. Answer in two sentences, the verdict first."\`

When both have answered, say in two sentences whether they agree and on what, and ask whether to make the fix. Their files and lines are enough: do not check them again first.
`;
export const says = "Get a second opinion from two fresh agents: one key for all retries?";

const NAMES = { claude: "Claude Code", codex: "Codex" };

export async function record(stage) {
  const dev = await stage.agent("claude", "@dev", ["--model", "sonnet"]);
  const film = new Film(stage, {
    rows: 24,
    panes: [{ block: dev.block, title: "Claude Code", note: "you" },
      [{ title: "a fresh agent", after: "answered · closed" }, { title: "a fresh agent", after: "answered · closed" }]],
    steps: ["you ask", "Claude runs rex-agents", "two agents work", "Claude compares"],
  });

  // Before the camera runs, as earlier in the day: the person has seen which test fails.
  // Claude has not said what the fix is: that is what the two are asked.
  await stage.said(dev.block, "Read src/charge.js and say in two lines what charge() does.");
  await stage.said(dev.block, "Run the tests. Say only which test fails, in one line, and nothing about why.");
  if (/Claude Code v\d/.test(stage.capture(dev.block, "text").split("\n").slice(-film.panes[0].rows).join("\n"))) throw new Error("Claude Code's greeting is still on screen. Give it one more thing to say before the camera runs.");

  // The panes a fan-out opens are found as they appear, and each is drawn in a place of its own.
  const placed = new Map();
  const place = () => {
    let listed;
    try {
      listed = JSON.parse(stage.rexAgents("list", "--json", "--session", stage.sid)).agents;
    } catch {
      return;
    }
    for (const agent of listed) {
      if (!/^rex-fanout:/.test(agent.windowLabel ?? "") || placed.has(agent.blockId) || placed.size >= 2) continue;
      placed.set(agent.blockId, 1 + placed.size);
      film.show(1 + placed.size - 1, agent.blockId, { title: NAMES[agent.harness] ?? agent.harness, note: "opened by rex-agents", skip: [PADDING, MAIL], tall: 40 });
      // The eye goes to the first of them.
      if (placed.size === 1) film.at(3, 1);
    }
  };

  // The first step is lit from the first picture on.
  film.at(1, 0);
  film.start();
  try {
    await film.rest(0.5);
    await stage.type(dev.block, says);
    await film.rest(0.7);
    stage.key(dev.block, "enter");
    await film.until(0, (text) => /rex-agents fanout/.test(text.replace(/\s+/g, " ")), { what: "Claude to run rex-agents fanout" });
    film.at(2, 0);
    // The command stands a moment with its step lit before the eye is taken to the agents it opens.
    await film.rest(1.5);
    const end = Date.now() + 120_000;
    while (placed.size < 2) {
      await film.alive();
      if (Date.now() > end) throw new Error(`Waited 120s for the two agents to open. Claude shows:\n${film.texts[0]}`);
      place();
      await delay(300);
    }
    // Both have answered when both have closed.
    await film.until(0, () => film.panes[1].block === null && film.panes[2].block === null, { what: "both agents to answer and close", within: 240_000 });
    film.at(4, 0);
    await delay(2500);
    await stage.quiet(dev.block);
    await film.rest(2.5);
    await film.stop();
  } catch (error) {
    film.running = false;
    error.message += film.panes.slice(1).map((pane, i) => `\n--- place ${i + 1} (${pane.title}) ---\n${film.texts[i + 1] ?? ""}`).join("");
    throw error;
  }
  return film;
}
