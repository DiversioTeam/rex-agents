// Run from the source root after pnpm build. The optional provider scene
// spends one read-only headless turn each on Claude and Codex.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanupLiveSession } from "../dist/tests/live-cleanup.js";

const scene = process.argv[2];
const run = (bin, args, env = process.env) => execFileSync(bin, args, {
  env, encoding: "utf8", timeout: 150000, stdio: ["ignore", "pipe", "pipe"],
});
const write = text => process.stdout.write(text);
const cyan = "\x1b[38;2;103;219;213m";
const white = "\x1b[38;2;240;246;255m";
const grey = "\x1b[38;2;160;177;201m";
const yellow = "\x1b[38;2;255;210;124m";
const reset = "\x1b[0m";

async function title(number, label) {
  write(`\x1b[?25l\n  ${cyan}rex-agents${grey}  /  ${number}   ${white}\x1b[1m${label}${reset}\n\n`);
  await delay(450);
}

// A refusal is written to stderr with a failing exit. Show it, folded to the frame.
function refusal(shell) {
  try {
    run("/bin/bash", ["-euo", "pipefail", "-c", shell]);
  } catch (error) {
    const words = String(error.stderr).trim().replace(/^Error: /u, "").split(/\s+/u);
    const rows = [""];
    for (const word of words) {
      if (rows.at(-1) && (rows.at(-1) + " " + word).length > 58) rows.push(word);
      else rows[rows.length - 1] += (rows.at(-1) ? " " : "") + word;
    }
    return rows.join("\n");
  }
  throw new Error("Expected a refusal");
}

// Only publish output matching the expected synthetic answer. Never record
// raw host paths, credentials, provider diagnostics or request identifiers.
async function command(lines, pattern, refused = false) {
  for (const [i, line] of lines.entries()) {
    write(i ? "    " : `  ${cyan}$ `);
    for (const piece of line.match(/.{1,5}/gu)) {
      write(white + piece);
      await delay(58);
    }
    write(reset + "\n");
  }
  const shell = lines.join("\n");
  const result = refused ? refusal(shell) : run("/bin/bash", ["-euo", "pipefail", "-c",
    process.env.RECORD_PROVIDERS === "yes" ? 'exec 2>"$PROGRESS"\n' + shell : shell]).trim();
  assert.ok(pattern.test(result), "Unexpected command result");
  for (const row of result.split("\n")) write(`    ${yellow}${row}${reset}\n`);
  write("\n");
  await delay(1050);
}

async function record(which) {
  if (which === "conversation") {
    await title("01", "Ask the same peer twice");
    await command(['rex-agents list --session "$sid" --json |', "jq -r '.agents[] | [.harness, .aliases[]] | join(\"  \")'"], /^rex-demo  @?notes$/);
    for (const [input, expected] of [["orbit", /^Turn 1 \| tibro$/], ["tibro", /^Turn 2 \| orbit$/]]) {
      await command([`rex-agents ask @notes ${input} --read-only --json |`, "jq -r .replyMarkdown"], expected);
    }
  } else if (which === "resume") {
    await title("02", "Resume without sending twice");
    await command(["rex-agents ask @notes comet --read-only --no-wait \\", "--json > job.json && jq -r .status job.json"], /^delivered$/);
    await command(['rex-agents wait "$(jq -r .requestId job.json)" --json |', "jq -r '.status, .replyMarkdown'"], /^completed\nTurn 3 \| temoc$/);
    await command(["rex-agents close @notes --json |", "jq '.closedBlocks | length'"], /^1$/);
  } else if (which === "adapter") {
    await title("03", "Check a custom harness");
    await command(["rex-agents adapters --check rex-demo.json --json |", "jq '{id, installed, interactive, headless}'"],
      /^\{\s+"id": "rex-demo",\s+"installed": true,\s+"interactive": true,\s+"headless": true\s+\}$/);
    await command(["rex-agents ask new:rex-demo hello --headless --json |", "jq -r .replyMarkdown"], /^Turn 1 \| olleh$/);
  } else if (which === "fanout" && process.env.RECORD_PROVIDERS === "yes") {
    await title("04", "Compare two independent answers");
    await command(["rex-agents fanout --harnesses claude,codex \\", "--read-only --headless --effort high --json \\",
      "'HTTP Too Many Requests. Just the status code.' |", "jq -r '.results[] | .harness + \"  \" + .replyMarkdown'"],
      /^claude  429\ncodex  429$/);
  } else if (which === "accounts") {
    await title("05", "See and switch accounts");
    await command(["rex-agents account"], /^harness +account +label +sign-in\nclaude +company +Company +signed in\ncodex +company +Company +signed in\n/);
    await command(['eval "$(rex-agents account shell)"', "acct use personal"], /^harness +account +label +sign-in\nclaude +personal +Personal +signed in\ncodex +personal +Personal +signed in\n/);
  } else if (which === "wrong-sign-in") {
    await title("06", "A wrong sign-in starts nothing");
    await command(["rex-agents ask new:claude --account client \\", '--headless --read-only "Review the tests"'],
      /^claude for "client" is signed in as "personal", not as\sthe\sone recorded\. Nothing was started\./, true);
  } else if (which === "sharing") {
    await title("07", "Accounts share all but the sign-in");
    await command(["rex-agents account share personal | fold -s -w 60"],
      /^"personal" on claude shares with ~\/\.claude: settings\.json,[\s\S]*projects[\s\S]*"personal" on codex shares with ~\/\.codex:[\s\S]*sessions[\s\S]*"personal" on pi shares nothing/);
  } else if (which === "takeover") {
    await title("08", "Agents move only where you said so");
    await command(["rex-agents account options --harness claude | fold -s -w 60"],
      /^harness +account +here +ready +conversations +takes over\n(?=[\s\S]*claude +company +yes +yes +shared +ask first)(?=[\s\S]*claude +personal +yes +shared +ask first)/);
    await command(["rex-agents account takeover personal on"],
      /^Only a person at a terminal can allow that\. Type it\syourself in a terminal: rex-agents account takeover\spersonal on\. Nothing was changed\./, true);
  } else throw new Error("Unknown demo");
  await delay(800);
}

if (scene === "--scene") {
  try { await record(process.argv[3]); } catch { process.exitCode = 1; }
} else {
  assert.ok(!scene || scene === "--providers" || scene === "--accounts");
  const out = resolve("docs/assets");
  const root = mkdtempSync(join(tmpdir(), "rex-record-"));
  const manifest = join(root, "rex-demo.json");
  const dir = join(root, "config", "rex-agents", "adapters");
  mkdirSync(dir, { recursive: true });
  writeFileSync(manifest, readFileSync("examples/rex-demo.json"), { mode: 0o600 });
  symlinkSync(manifest, join(dir, "rex-demo.json"));
  symlinkSync(resolve("dist/src/cli.js"), join(root, "rex-agents"));
  const env = { ...process.env, REX_BLOCK: "", REX_AGENTS_STATE_DIR: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"), REX_DEMO_BIN: resolve("examples/rex-demo"),
    PATH: root + ":" + process.env.PATH, RECORD_PROVIDERS: scene === "--providers" ? "yes" : "no",
    PROGRESS: join(root, "progress"), SCRIPT: resolve("scripts/record-demos.mjs"), SHELL: "/bin/sh" };
  const shared = () => env;
  const program = (cmd, args) => JSON.parse(run(cmd, [...args, "--json"], env));
  // Two invented accounts in a home folder of their own. No sign-in of this machine is read or used.
  function accounts() {
    const home = join(root, "home");
    const mine = { ...env, HOME: home, XDG_DATA_HOME: join(root, "data") };
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete mine[name];
    const number = digit => `${digit.repeat(8)}-0000-4000-8000-${digit.repeat(12)}`;
    const signIn = (folder, claude, codex) => {
      mkdirSync(folder.claude, { recursive: true });
      writeFileSync(join(folder.claude, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: number(claude) } }));
      if (!codex) return;
      mkdirSync(folder.codex, { recursive: true });
      writeFileSync(join(folder.codex, "auth.json"), JSON.stringify({ tokens: { account_id: number(codex) } }));
    };
    const kept = name => ({ claude: join(mine.XDG_DATA_HOME, "rex-agents", "accounts", "claude", name),
      codex: join(mine.XDG_DATA_HOME, "rex-agents", "accounts", "codex", name) });
    signIn({ claude: home, codex: join(home, ".codex") }, "1", "2");
    // What somebody who has used both for a while has in the usual folders.
    for (const folder of [".claude/skills", ".claude/projects", ".codex/skills", ".codex/sessions"]) mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "Be brief.\n");
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "invented"\n');
    run("rex-agents", ["account", "add", "company", "--usual"], mine);
    run("rex-agents", ["account", "add", "personal"], mine);
    signIn(kept("personal"), "3", "4");
    run("rex-agents", ["account", "adopt", "personal"], mine);
    capture("accounts", mine);
    capture("sharing", mine);
    // Nobody is at a terminal in a recording, as nobody is when an agent runs the command.
    capture("takeover", { ...mine, REX_BLOCK: "" });
    // A folder set up for a client, where the personal account signed in by mistake.
    run("rex-agents", ["account", "add", "client", "--harness", "claude"], mine);
    signIn(kept("client"), "3", "");
    capture("wrong-sign-in", mine);
  }
  function capture(name, env = shared()) {
    console.log("Recording " + name);
    const raw = join(root, name + ".cast");
    const file = join(out, name + ".cast");
    const gif = join(out, name + ".gif");
    const args = ["rec", "--headless", "--return", "--quiet", "--window-size", "64x20", "-f", "asciicast-v2",
      "-c", 'node "$SCRIPT" --scene ' + name, raw];
    run("asciinema", args, env);
    const [, ...events] = readFileSync(raw, "utf8").trim().split("\n");
    const stream = events.map(line => JSON.parse(line)).filter(([,type]) => type === "o");
    const height = 1 + stream.reduce((n, event) => n + event[2].split("\n").length - 1, 0);
    stream.at(-1)[2] += "\x1b[?25h";
    let time = 0, prev = 0;
    const body = stream.map(([t, type, text]) => {
      time += Math.min(t - prev, 1.2);
      prev = t;
      return JSON.stringify([Number(time.toFixed(3)), type, text]);
    });
    const data = [JSON.stringify({ version: 2, width: 64, height }), ...body].join("\n") + "\n";
    assert.doesNotMatch(stream.map(e => e[2]).join(""), /\/[a-z]+\/|[a-f0-9]{24}|block:|session:/i);
    writeFileSync(file, data);
    run("agg", ["--font-family", "DejaVu Sans Mono", "--font-size", "30", "--line-height", "1.35",
      "--theme", "github-dark", "--last-frame-duration", "4", file, gif]);
  }
  const old = process.cwd();
  const anchor = join(root, "anchor");
  writeFileSync(anchor, "");
  process.chdir(root);
  try {
    if (scene === "--accounts") {
      process.chdir(old);
      try { accounts(); } finally { rmSync(root, { recursive: true }); }
    } else if (scene) {
      process.chdir(old);
      console.log("Private progress file", env.PROGRESS);
      try { capture("fanout"); } finally { rmSync(root, { recursive: true }); }
    } else {
      const session = JSON.parse(run("rex", ["new", "record-" + process.pid, "--shell=none", "--json", "--",
        "/bin/sh", "-c", 'while test -f "$1"; do sleep 1; done', "anchor", anchor], env));
      env.sid = session.session_id;
      env.REX_BLOCK = session.initial_windows[0].block_ids[0];
      try {
        program("rex-agents", ["spawn", "rex-demo", "--as", "@notes", "--session", env.sid, "--read-only"]);
        capture("conversation");
        capture("resume");
        capture("adapter");
        accounts();
      } finally {
        process.chdir(old);
        cleanupLiveSession({
          anchor: env.REX_BLOCK,
          blocks: () => program("rex", ["block", "ls", "-s", env.sid]).blocks.map(b => b.block_id),
          closeOwned: () => assert.equal(program("rex-agents", ["close", "--mine", "--include-needs-human"]).skipped.length, 0),
          killSession: () => run("rex", ["kill", env.sid], env),
          stopAnchor: () => rmSync(anchor, { force: true }),
          removeState: () => rmSync(root, { recursive: true }),
        });
      }
    }
  } finally { process.chdir(old); }
}
