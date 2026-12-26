// Clip 1: a person asks their agent to ask another agent. Real Claude Code on the left, real Codex on the right.
import { Film } from "../film.mjs";

export const name = "ask";
export const fixture = "payments-api";
export const says = "Ask @reviewer why 504 retries double-charge.";

export async function record(stage) {
  const reviewer = await stage.agent("codex", "@reviewer", ["--read-only"]);
  const dev = await stage.agent("claude", "@dev", ["--model", "sonnet"]);
  const film = new Film(stage, {
    panes: [{ block: dev.block, title: "Claude Code", note: "you" }, { block: reviewer.block, title: "Codex", note: "@reviewer" }],
    steps: ["you ask", "Claude runs rex-agents", "Codex answers", "Claude reports"],
  });

  // Before the camera runs, as earlier in the day: the reviewer has read the code, and the person has seen
  // the test fail. Each tool's greeting, which names the plan it is on, has scrolled away by then.
  await stage.said(reviewer.block, "Read src/charge.js and docs/provider-notes.md. I will ask about the retry later. Say only: Ready.");
  // Codex says at its foot that it was started with an option. Read and put away, as a person would.
  stage.key(reviewer.block, "f2");
  await stage.quiet(reviewer.block);
  stage.key(reviewer.block, "escape");
  await stage.said(dev.block, "Show me the retry loop in src/charge.js, nothing else.");
  await stage.said(dev.block, "Run the tests and tell me in two lines what fails.");
  if (/Claude Code v\d/.test(stage.capture(dev.block, "text").split("\n").slice(-film.rows).join("\n"))) throw new Error("Claude Code's greeting is still on screen. Give it one more thing to say before the camera runs.");
  film.start();
  try {
    await film.rest(1.2);
    film.at(1, 0);
    await stage.type(dev.block, says);
    await film.rest(0.7);
    stage.key(dev.block, "enter");
    await film.until(0, (text) => /rex-agents ask/.test(text), { what: "Claude to run rex-agents" });
    film.at(2, 0);
    await film.until(1, (text) => /double-charge|charge a card twice|charged twice/i.test(text), { what: "the question to arrive at Codex" });
    film.at(3, 1);
    // Codex is done when its answer is back with Claude, and Claude when it waits for the person again.
    await film.until(0, (text) => /idempotency|key/i.test(text) && !/esc to interrupt/i.test(text), { within: 240_000, what: "Claude to report" });
    film.at(4, 0);
    await film.rest(2.5);
    await film.stop();
  } catch (error) {
    film.running = false;
    throw error;
  }
  return film;
}
