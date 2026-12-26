// Clip 4: a person at their terminal with two accounts. They see which one each tool starts on, switch the
// terminal to the other, and try a folder where the wrong account signed in. No agent runs: who is signed in
// is an invented number in an invented home, and no sign-in of this machine is read.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Film } from "../film.mjs";
import { number } from "../stage.mjs";

export const name = "accounts";
export const fixture = "payments-api";
export const invented = true;

const TYPED = ["rex-agents account", "acct use personal", 'rex-agents ask new:claude --account acme-corp --read-only "Review the tests"'];

export async function record(stage) {
  // Before the camera runs: what somebody who has used both tools for a while has, two named accounts, and a
  // folder set up for a client where the personal account signed in by mistake. (The client's name is as long
  // as it is so that the terminal's own wrap of the refusal falls between two words.)
  for (const folder of [".claude/skills", ".claude/projects", ".codex/skills", ".codex/sessions"]) mkdirSync(join(stage.home, folder), { recursive: true });
  // Named for the two tools this person uses. Pi does not say who is signed in, so it has no part in this.
  for (const harness of ["claude", "codex"]) {
    stage.rexAgents("account", "add", "work", "--usual", "--label", "Work", "--harness", harness);
    stage.rexAgents("account", "add", "personal", "--label", "Personal", "--harness", harness);
  }
  stage.rexAgents("account", "add", "acme-corp", "--harness", "claude", "--label", "Acme Corp");
  const folder = (account, harness) => JSON.parse(stage.rexAgents("account", "list", "--json")).accounts.find((one) => one.account === account && one.harness === harness).home;
  const signIn = (account, claude, codex) => {
    mkdirSync(folder(account, "claude"), { recursive: true });
    writeFileSync(join(folder(account, "claude"), ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: number(claude) } }));
    if (!codex) return;
    mkdirSync(folder(account, "codex"), { recursive: true });
    writeFileSync(join(folder(account, "codex"), "auth.json"), JSON.stringify({ tokens: { account_id: number(codex) } }));
  };
  signIn("personal", "3", "4");
  for (const harness of ["claude", "codex"]) stage.rexAgents("account", "adopt", "personal", harness);
  signIn("acme-corp", "3");

  const shell = stage.shell();
  const film = new Film(stage, {
    cols: 95,
    panes: [{ block: shell.block, title: "your terminal", note: "two accounts on one machine" }],
    steps: ["see your accounts", "switch this terminal", "a wrong sign-in starts nothing"],
  });
  // What a shell profile does once: `acct` is there from then on.
  stage.send(shell.block, 'eval "$(rex-agents account shell)"; clear');
  stage.key(shell.block, "enter");
  await delay(1500);

  const typed = async (text, done) => {
    await stage.type(shell.block, text);
    await film.rest(0.5);
    stage.key(shell.block, "enter");
    await film.until(0, done, { what: `the answer to: ${text}`, within: 60_000 });
    await film.rest(2.2);
  };
  film.at(1, 0);
  film.start();
  try {
    await film.rest(0.5);
    await typed(TYPED[0], (text) => /codex +work +Work +signed in/.test(text));
    film.at(2, 0);
    await typed(TYPED[1], (text) => /codex +personal +Personal +signed in/.test(text));
    film.at(3, 0);
    await typed(TYPED[2], (text) => /with the right account/.test(text.replace(/\n/g, "")));
    await film.rest(1.5);
    await film.stop();
  } catch (error) {
    film.running = false;
    throw error;
  }
  return film;
}
