// A private place to record in: an invented home with an invented repository, a Rex session of its own, and
// real coding agents that see nothing of the person's own setup. The agents use the person's own sign-ins,
// copied for the length of the recording and removed after it.
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SECRET = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/;
const FOLDERS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"];

/** Every text in a JSON value with the name of its field, for the list of words that may never be drawn. */
function texts(value, field = "", out = []) {
  if (typeof value === "string") out.push([field, value]);
  else if (value && typeof value === "object") for (const [name, one] of Object.entries(value)) texts(one, name, out);
  return out;
}

/**
 * Opens the stage. `fixture` is a folder under `examples/`. Returns what a clip needs: the session, how to
 * start an agent, how to type and read, and `close()`, which must run whatever happens.
 */
export async function openStage(options) {
  // Agents print whole paths, so the invented home is nowhere under the real one. It is in the folder the
  // system keeps for this user alone (`/run/user/…` on Linux, the user's own temporary folder on a Mac),
  // only this user can open it, and it is gone when the stage closes.
  let tmp = tmpdir();
  try {
    if (process.env.XDG_RUNTIME_DIR) {
      accessSync(process.env.XDG_RUNTIME_DIR, constants.W_OK);
      tmp = process.env.XDG_RUNTIME_DIR;
    }
  } catch {
    // No such folder here: the system's own folder for temporary files.
  }
  const base = mkdtempSync(join(tmp, "ada-"));
  try {
    return await build(base, options);
  } catch (error) {
    // A stage that did not open leaves nothing: the copied sign-ins go, and the session's one pane ends
    // when the file it waits on does.
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
}

/** An invented account number, the same digit all through: it names nobody. */
export const number = (digit) => `${digit.repeat(8)}-0000-4000-8000-${digit.repeat(12)}`;

// What a person has answered long ago: the first-run pages, and Claude Code's offer of its automatic mode
// at a second start ("no, keep asking me").
const ANSWERED = { hasCompletedOnboarding: true, theme: "dark", hasSeenAutoDefaultNudge: true };

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

async function build(base, { fixture, root = HERE, cli = join(HERE, "dist", "src", "cli.js"), notes = "", invented = false, first = {}, second = {} }) {
  const real = homedir();
  const home = base;
  const bin = join(base, ".bin");
  const repo = join(home, fixture);
  mkdirSync(join(home, ".claude"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);

  // What may never be drawn: this machine's own names, and every word of the sign-ins that reads like one.
  // Each with what it is, so a take that is stopped can say why without saying the word.
  const never = new Map([[real, "the home folder"], [userInfo().username, "the user's name on this machine"], [hostname(), "this machine's name"]]);
  const signIns = [];
  const signIn = (from, to, soon) => {
    if (!existsSync(from)) throw new Error(`No sign-in at ${from.replace(real, "~")}. Sign in to that tool first.`);
    const held = JSON.parse(readFileSync(from, "utf8"));
    const left = soon(held);
    if (left !== null && left < 45 * 60_000) throw new Error(`The sign-in at ${from.replace(real, "~")} is renewed within 45 minutes. A copy that renews first signs the original out: start that tool once, then record.`);
    for (const [field, text] of texts(held)) {
      if (text.length >= 6 && text.length <= 80 && !/^https?:|^[a-z_:. -]+$/i.test(text)) never.set(text, `"${field}" of the sign-in at ${from.replace(real, "~")}`);
    }
    cpSync(from, to);
    chmodSync(to, 0o600);
    signIns.push({ from, to });
  };
  // Claude Code's usual sign-in: the person's own, or the one the recording was given (`first.claude`, a
  // folder with `.credentials.json` and `.claude.json`) when a clip needs a particular account to start on.
  const usual = first.claude ? { held: join(first.claude, ".credentials.json"), account: join(first.claude, ".claude.json") }
    : { held: join(real, ".claude", ".credentials.json"), account: join(real, ".claude.json") };
  // A clip in which no agent runs (`invented`) copies no sign-in at all: who is signed in is a made-up number.
  if (invented) {
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: number("2") } }), { mode: 0o600 });
  } else {
    signIn(usual.held, join(home, ".claude", ".credentials.json"), (held) => (held.claudeAiOauth?.expiresAt ?? 0) - Date.now());
    signIn(join(real, ".codex", "auth.json"), join(home, ".codex", "auth.json"), () => null);
  }
  // Who an account is: its names, its address and its numbers. Not its role or its kind of plan.
  const who = (file, what) => {
    try {
      const account = JSON.parse(readFileSync(file, "utf8")).oauthAccount ?? {};
      for (const [field, text] of texts(account)) if (text.length >= 4 && /name|mail|uuid|id$/i.test(field)) never.set(text, `"${field}" of ${what}`);
      return account;
    } catch {
      // No note about the account: nothing more to keep out, and nothing to say who is signed in.
      return undefined;
    }
  };
  const mine = invented ? { organizationUuid: number("1") } : who(usual.account, "the Claude account");

  cpSync(join(root, "examples", fixture), repo, { recursive: true });
  // What the clip's project tells its agent about rex-agents, as a person would have written it once.
  if (notes) writeFileSync(join(repo, "CLAUDE.md"), readFileSync(join(repo, "CLAUDE.md"), "utf8").trimEnd() + "\n" + notes);
  const git = (...args) => execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", fixture);
  // The invented folder is this recording's own, so both tools are told it is trusted, as a person would answer.
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ ...ANSWERED, oauthAccount: mine,
    projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 3 } } }));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ spinnerTipsEnabled: false, enabledPlugins: { "cc-plugin-buddy@builtin": false }, permissions: { defaultMode: "default", allow: ["Bash(rex-agents:*)", "Bash(node --test:*)", "Bash(npm test:*)"] } }));
  writeFileSync(join(home, ".codex", "config.toml"), `model_reasoning_effort = "low"\n\n[projects."${repo}"]\ntrust_level = "trusted"\n`);

  // The tools as a person has them on their path. Each agent starts with the invented home.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET.test(name) && !FOLDERS.includes(name)));
  const which = (tool) => execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8", env }).trim();
  const shim = (name, line) => writeFileSync(join(bin, name), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  // A path as one word of a shell, whatever is in it.
  const sq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
  shim("rex-agents", `exec ${sq(process.execPath)} ${sq(cli)} "$@"`);
  // A pane gets the Rex server's surroundings, not this shell's. Each agent is started with the invented home,
  // with `rex-agents` and `node` where its own shell finds them, and with this stage's names for panes.
  const tools = `${bin}:${dirname(process.execPath)}`;
  // A clip in which no agent runs is a machine with Claude Code and Codex on it and nothing else: its
  // terminal finds only this stage's own commands and the system's.
  if (invented) shim("rex", `exec ${sq(which("rex"))} "$@"`);
  const found = invented ? sq(`${bin}:/usr/bin:/bin`) : `${sq(tools)}:"$PATH"`;
  const state = join(base, ".state");
  // Whatever the Rex server was started with, nothing that is named like a secret reaches a pane.
  const bare = `for v in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | grep -E 'KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL'); do unset "$v"; done`;
  // Nor a folder or an address that the server was started with for its own tools: a pane would use the real
  // one. One that points into the invented home is this stage's own (a move names the account's folder so).
  const apart = `for v in ${FOLDERS.join(" ")}; do eval "p=\\\${$v:-}"; case "$p" in ${sq(home)}/*) ;; *) unset "$v" ;; esac; done`;
  const own = `export HOME=${sq(home)} PATH=${found} REX_AGENTS_STATE_DIR=${sq(state)} XDG_CONFIG_HOME=${sq(join(home, ".config"))} XDG_DATA_HOME=${sq(join(home, ".local", "share"))}`;
  for (const tool of ["claude", "codex"]) {
    // No grey guess at what the person types next: on film it reads as something they typed.
    // Where no agent runs, the two are only there to be found: such a clip needs neither on this machine.
    shim(tool, invented ? "exit 1" : `${bare}\n${apart}\n${own} CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false\nexec ${sq(which(tool))} "$@"`);
  }
  // A person's own terminal in the project: a short prompt, no history, nothing of this machine's setup.
  shim("demo-shell", `${bare}\n${apart}\n${own}\ncd ${sq(repo)}\nPS1='\\[\\033[38;2;103;219;213m\\]${fixture}\\[\\033[0m\\] $ ' HISTFILE= exec /bin/bash --norc --noprofile -i`);
  const rex = which("rex");
  Object.assign(env, { HOME: home, PATH: invented ? `${bin}:/usr/bin:/bin` : `${bin}:${env.PATH}`, REX_AGENTS_STATE_DIR: state,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), REX_BLOCK: "" });

  const run = (tool, args, more = {}) => execFileSync(tool, args, { cwd: repo, env, encoding: "utf8", timeout: 180_000, stdio: ["ignore", "pipe", "pipe"], ...more });
  const anchor = join(base, ".anchor");
  writeFileSync(anchor, "");
  const session = JSON.parse(run(rex, ["new", `rex-agents-demo-${process.pid}`, "--shell=none", "--json", "--",
    "/bin/sh", "-c", 'while test -f "$1"; do sleep 1; done', "anchor", anchor]));
  const sid = session.session_id;
  env.REX_BLOCK = session.initial_windows[0].block_ids[0];
  run("rex-agents", ["setup"]);

  const stage = {
    home, repo, env, sid, never, invented,
    run,
    rexAgents: (...args) => run("rex-agents", args),
    /** A text with every word that may never be drawn struck out: for saying where one turned up. */
    struck: (text) => [...never.keys()].sort((a, b) => b.length - a.length).reduce((out, word) => out.split(word).join("█".repeat(6)), String(text)),
    /** One pane's screen: `vt` with its colours, `text` without. */
    capture: (block, format = "vt") => run("rex", ["capture", "-s", sid, "-b", block, `--format=${format}`]),
    resize: (block, columns, rows) => void run("rex", ["api", "call", "-s", sid, "block.method", JSON.stringify({ block_id: block, method: "resize", args: { columns, rows } })]),
    key: (block, key) => void run("rex", ["send-key", "-s", sid, "-b", block, key]),
    // What is typed goes in on standard input, so that no list of running programs ever holds it.
    send: (block, text) => void run("rex", ["send", "-s", sid, "-b", block], { input: text, stdio: ["pipe", "pipe", "pipe"] }),
    /** Types as a person does: a few characters at a time, not evenly. */
    async type(block, text, { perSecond = 28 } = {}) {
      for (let i = 0; i < text.length;) {
        const n = 1 + Math.floor(Math.random() * 3);
        stage.send(block, text.slice(i, i + n));
        i += n;
        await delay((n * 1000 / perSecond) * (0.6 + Math.random() * 0.8));
      }
    },
    /** Waits until a pane's text passes `test`, and returns the text. */
    async until(block, test, { within = 120_000, every = 250, what = "the pane" } = {}) {
      const end = Date.now() + within;
      for (;;) {
        const text = stage.capture(block, "text");
        if (test(text)) return text;
        if (Date.now() > end) throw new Error(`Waited ${within / 1000}s for ${what}. Its last rows:\n${text.trimEnd().split("\n").slice(-12).join("\n")}`);
        await delay(every);
      }
    },
    /** Waits until a pane has not been at work for a while. Both tools say "esc to interrupt" while they are. */
    async quiet(block, { within = 240_000, still = 1800 } = {}) {
      const end = Date.now() + within;
      let since = null;
      for (;;) {
        const busy = /esc to interrupt/i.test(stage.capture(block, "text"));
        since = busy ? null : (since ?? Date.now());
        if (since !== null && Date.now() - since >= still) return;
        if (Date.now() > end) throw new Error(`A pane was still at work after ${within / 1000}s.`);
        await delay(300);
      }
    },
    /** Something a person said earlier, before the camera runs: typed, sent, and answered. */
    async said(block, text) {
      stage.send(block, text);
      await delay(600);
      stage.key(block, "enter");
      await delay(2500);
      await stage.quiet(block);
    },
    /**
     * A second account, named and signed in: `rex-agents account add`, the sign-in the recording was given
     * (`second.claude`, a folder with `.credentials.json` and `.claude.json`) copied into the account's own
     * folder, and `account adopt`. The copy is removed with the stage, like the first.
     */
    account(name, label) {
      if (!second.claude) throw new Error("This clip moves a conversation to a second account. Give a second Claude sign-in: --second-claude FOLDER.");
      run("rex-agents", ["account", "add", name, "--label", label]);
      const folder = JSON.parse(run("rex-agents", ["account", "list", "--json"])).accounts.find((one) => one.account === name && one.harness === "claude").home;
      signIn(join(second.claude, ".credentials.json"), join(folder, ".credentials.json"), (held) => (held.claudeAiOauth?.expiresAt ?? 0) - Date.now());
      const kept = existsSync(join(folder, ".claude.json")) ? JSON.parse(readFileSync(join(folder, ".claude.json"), "utf8")) : {};
      writeFileSync(join(folder, ".claude.json"), JSON.stringify({ ...kept, ...ANSWERED, oauthAccount: who(join(second.claude, ".claude.json"), "the second Claude account"),
        projects: { ...kept.projects, [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 3 } } }), { mode: 0o600 });
      run("rex-agents", ["account", "adopt", name, "claude"]);
      return folder;
    },
    /** A person's terminal in the project, in a pane of its own. */
    shell() {
      const made = JSON.parse(run("rex", ["split", "-s", sid, "-b", env.REX_BLOCK, "--shell=none", "--focus=false", "--json", "--", join(bin, "demo-shell")]));
      return { block: made.block_ids[0] };
    },
    /** Starts a real agent in a pane of its own and answers the question about trusting this invented folder. */
    async agent(harness, alias, options = []) {
      let out;
      try {
        out = run("rex-agents", ["spawn", harness, "--session", sid, "--as", alias, "--json", ...options]);
      } catch (error) {
        out = String(error.stdout ?? "");
        const block = out.match(/block:[0-9a-f-]+/)?.[0];
        if (!block || !/trust/i.test(out + stage.capture(block, "text"))) throw new Error(`${harness} did not start: ${out.slice(0, 400)}`);
        // The folder is this recording's own. Claude Code offers "No" first, Codex "Trust" first.
        if (harness === "claude") stage.key(block, "down");
        stage.key(block, "enter");
        await delay(4000);
        return { block, alias, harness, leased: false };
      }
      return { block: JSON.parse(out).blockId, alias, harness, leased: true };
    },
    close() {
      const kept = [];
      try {
        run("rex-agents", ["close", "--mine", "--include-needs-human", "--json"]);
      } catch {
        // The session goes next, and every pane in it with it.
      }
      rmSync(anchor, { force: true });
      try {
        run("rex", ["kill", sid]);
      } catch {
        kept.push(`session ${sid}`);
      }
      // A copy that was renewed is no longer the sign-in the person has. Say so before it is gone.
      for (const { from, to } of signIns) {
        if (existsSync(to) && readFileSync(to, "utf8") !== readFileSync(from, "utf8")) kept.push(`the sign-in copied from ${from.replace(real, "~")} changed while recording: sign in to that tool again if it asks`);
      }
      // A move leaves a waiter behind that writes how it went when it ends, which can be after its pane is
      // gone. The folder is taken away again until nothing brings it back.
      const moved = existsSync(join(state, "moves"));
      rmSync(base, { recursive: true, force: true });
      for (let i = 0; moved && i < 12; i++) {
        execFileSync("sleep", ["0.5"]);
        if (existsSync(base)) rmSync(base, { recursive: true, force: true });
      }
      return kept;
    },
  };
  return stage;
}
