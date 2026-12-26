import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { extractResumeUuidFromCommand } from "../src/adapters/claude.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { addAccount, adoptAccount, getAccountHome } from "../src/core/accounts.js";
import { conversationCwd, moveToAccount, queueSelfMove, readMoveStatus, waitAndMove } from "../src/core/move.js";
import { setTakesOver } from "../src/core/accounts.js";
import type { NewPaneResult, RexBlockModes, RexBlockProcess, RexBlockSummary, RexClient, RexResumeRecord, RexSessionInspect, RexSessionSummary, RexWhoami, RexWindowSummary } from "../src/rex/client.js";
import type { Osc7501Record } from "../src/rex/osc.js";
import { createPreSpawnLease, getProcessStartSignature, listPaneAliases, readAccountBinding, registerPaneSession, setPaneAlias, updateLease, writeAccountBinding } from "../src/rex/state.js";

const made: string[] = [];
const children: ChildProcess[] = [];
after(() => {
  for (const child of children) child.kill();
});
process.on("exit", () => {
  for (const child of children) child.kill();
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A Rex that opens a pane by writing down what it was asked to run. What runs there is up to the test. */
class FakeRex {
  who: RexWhoami = { host_id: "host-local", instance_id: "instance-1", session_id: "session:1", block_id: "block:caller" } as RexWhoami;
  blocks: RexBlockSummary[] = [];
  processes = new Map<string, RexBlockProcess>();
  statuses = new Map<string, Osc7501Record[]>();
  screens = new Map<string, string>();
  windows: RexWindowSummary[] = [{ window_id: "window:work", label: "Billing fix" }, { window_id: "window:caller", label: "Lead" }] as RexWindowSummary[];
  opened: { command: string[]; name?: string; cwd?: string }[] = [];
  closedBlocks: string[] = [];
  onOpen?: (block: string, command: string[]) => void;
  whoami(): RexWhoami { return this.who; }
  listSessions(): RexSessionSummary[] { return [{ session_id: "session:1", label: "main" }] as RexSessionSummary[]; }
  listWindows(): RexWindowSummary[] { return this.windows; }
  inspectSession(sessionId: string): RexSessionInspect { return { session_id: sessionId, active_window_id: "window:caller", windows: this.windows } as RexSessionInspect; }
  listBlocks(): RexBlockSummary[] { return this.blocks.filter((one) => !this.closedBlocks.includes(one.block_id)); }
  getBlockProcess(blockId: string): RexBlockProcess { return this.processes.get(blockId) ?? {}; }
  getBlockProgramStatus(blockId: string): Osc7501Record[] { return this.statuses.get(blockId) ?? []; }
  resumes = new Map<string, RexResumeRecord[]>();
  getBlockResumeRecords(blockId: string): RexResumeRecord[] { return this.resumes.get(blockId) ?? []; }
  getBlockTitle(): string { return ""; }
  getBlockModes(): RexBlockModes { return { screen: "primary" } as RexBlockModes; }
  captureBlock(blockId: string): string { return this.screens.get(blockId) ?? ""; }
  typed: { block: string; text: string }[] = [];
  /** What a pane does with a paste: it shows it in its input, and takes it when Enter is allowed. */
  async submitText(block: string, text: string, delivery: { confirmPaste: () => Promise<void> }): Promise<void> {
    const before = this.screens.get(block) ?? "";
    this.screens.set(block, before.replace(/❯ \n$/, `❯ ${text}\n`));
    await delivery.confirmPaste();
    this.screens.set(block, before);
    this.typed.push({ block, text });
  }
  openWindow(opts: { command: string[]; name?: string; cwd?: string }): NewPaneResult {
    const block = `block:new${this.opened.length + 1}`;
    this.opened.push({ command: opts.command, name: opts.name, cwd: opts.cwd });
    this.blocks.push({ block_id: block, window_id: `window:new${this.opened.length}`, creator_name: "com.superlogical.terminal" } as RexBlockSummary);
    this.onOpen?.(block, opts.command);
    return { window_id: `window:new${this.opened.length}`, block_ids: [block] };
  }
  openSplit(): NewPaneResult { throw new Error("a move opens a tab, never a split"); }
  closeBlock(blockId: string): void { this.closedBlocks.push(blockId); }
  closeWindow(): void {}
}

const OLD = "11111111-2222-4333-8444-555555555555";

interface World {
  fake: FakeRex;
  rex: RexClient;
  registry: AdapterRegistry;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The conversation file of the pane that is moved. */
  talk: string;
  personal: string;
  /** A program that stands in for the harness in the new pane. */
  stand: () => number;
  move: (extra?: Record<string, unknown>) => ReturnType<typeof moveToAccount>;
}

/** A home with a company account in the usual folder, a personal one beside it, and one Claude pane that talks. */
async function world(opts: { leased?: boolean } = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-"));
  made.push(dir);
  const cwd = process.cwd();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_DATA_HOME: join(dir, ".local", "share"),
    REX_AGENTS_STATE_DIR: join(dir, "state"),
    REX_BLOCK: "block:caller",
  };
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  mkdirSync(join(dir, ".claude", "projects", slug), { recursive: true });
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-company" } }));
  const talk = join(dir, ".claude", "projects", slug, `${OLD}.jsonl`);
  writeFileSync(talk, JSON.stringify({ type: "user", cwd, sessionId: OLD, message: { role: "user", content: "Fix the billing webhook" } }) + "\n" +
    JSON.stringify({ type: "assistant", cwd, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }) + "\n");
  addAccount("company", { usual: true, harnesses: ["claude"] }, env);
  addAccount("personal", { harnesses: ["claude"] }, env);
  const personal = getAccountHome("claude", "personal", env);
  writeFileSync(join(personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-personal" } }));
  adoptAccount("personal", ["claude"], env);

  const fake = new FakeRex();
  fake.blocks = [
    { block_id: "block:caller", window_id: "window:caller", creator_name: "com.superlogical.terminal" },
    { block_id: "block:work", window_id: "window:work", creator_name: "com.superlogical.terminal" },
  ] as RexBlockSummary[];
  fake.processes.set("block:caller", { foreground: { pid: process.ppid, name: "zsh", cwd } });
  fake.processes.set("block:work", { foreground: { pid: process.pid, name: "claude", cwd } });
  fake.statuses.set("block:work", [{ state: "idle", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
  fake.screens.set("block:work", "● Done.\n❯ \n");
  registerPaneSession({ blockId: "block:work", pid: process.pid, harness: "claude", sessionId: OLD, transcriptPath: talk, cwd }, env);
  writeAccountBinding({ blockId: "block:work", harness: "claude", account: "company", folder: join(dir, ".claude"), usual: true, identity: "org-company", unchecked: false, pid: process.pid }, env);
  await setPaneAlias({ alias: "billing", blockId: "block:work", serverInstanceId: "instance-1", hostId: "host-local", harness: "claude" }, env);
  if (opts.leased) {
    const { leaseId } = await createPreSpawnLease({ hostId: "host-local", serverInstanceId: "instance-1", sessionId: "session:1", harness: "claude", cwd, ephemeral: false, account: "company", ownerBlockId: "block:caller" }, env);
    await updateLease(leaseId, { status: "active", blockId: "block:work", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) }, env);
  }
  const stand = () => {
    const child = spawn("sleep", ["120"], { stdio: "ignore" });
    // The test run is over when the tests are, not when the stand-ins are.
    child.unref();
    children.push(child);
    return child.pid!;
  };
  // What a harness that found the conversation looks like: its program runs and waits for a prompt.
  fake.onOpen = (block, command) => {
    const pid = stand();
    // Claude tells the terminal itself which conversation it runs.
    fake.resumes.set(block, [{ program: "claude", rule: "claude", command: ["claude", "--resume", command[command.indexOf("--session-id") + 1]!] }] as RexResumeRecord[]);
    fake.processes.set(block, { foreground: { pid, name: "claude", cwd } });
    fake.statuses.set(block, [{ state: "idle", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
    fake.screens.set(block, "❯ Fix the billing webhook\n● Done.\n❯ \n");
  };
  const real = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  // The harness itself is this test's node: nothing here may depend on what is installed on this machine.
  const registry = new AdapterRegistry(real.list().map((one) => ({ ...one, resolveBinary: () => ({ executable: process.execPath, prefixArgs: [], source: "path" as const }) })));
  const rex = fake as unknown as RexClient;
  const move = (extra: Record<string, unknown> = {}) => moveToAccount(rex, registry, { target: "@billing", account: "personal", settleMs: 20, bootTimeoutMs: 8000, env, ...extra });
  return { fake, rex, registry, env, cwd, talk, personal, stand, move };
}

test("a conversation moves to another account as a copy in a new tab, and its names go with it", async () => {
  const w = await world({ leased: true });
  const before = readFileSync(w.talk, "utf8");
  const moved = await w.move();

  // One tab, on the other account, as a copy of that conversation under an id of its own.
  assert.equal(w.fake.opened.length, 1);
  const { command, name, cwd } = w.fake.opened[0]!;
  assert.equal(command[0], "/usr/bin/env");
  assert.ok(command.includes(`CLAUDE_CONFIG_DIR=${w.personal}`), command.join(" "));
  const at = command.indexOf("--resume");
  assert.deepEqual(command.slice(at, at + 4), ["--resume", OLD, "--fork-session", "--session-id"]);
  const copy = command[at + 4]!;
  assert.match(copy, /^[0-9a-f-]{36}$/);
  assert.notEqual(copy, OLD);
  assert.equal(name, "Billing fix");
  assert.equal(cwd, w.cwd);
  // The command really starts something on that account: env's options stand before what it sets.
  const tried = spawnSync(command[0]!, [...command.slice(1, command.indexOf(process.execPath)), "sh", "-c", 'printf %s "$CLAUDE_CONFIG_DIR"'], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(tried.stdout, w.personal, tried.stderr);

  assert.deepEqual(moved.from, { blockId: "block:work", account: "company", conversation: OLD });
  assert.equal(moved.to.blockId, "block:new1");
  assert.equal(moved.to.account, "personal");
  assert.equal(moved.to.conversation, copy);
  assert.deepEqual(moved.to.aliases, ["billing"]);
  assert.equal(listPaneAliases({ blockId: "block:new1" }, w.env)[0]?.alias, "billing");
  assert.deepEqual(listPaneAliases({ blockId: "block:work" }, w.env), []);
  // The new pane is held to "personal" from its first prompt on.
  const bound = readAccountBinding("block:new1", w.env);
  assert.equal(bound.state === "found" ? bound.binding.account : null, "personal");
  assert.equal(bound.state === "found" ? bound.binding.identity : null, "org-personal");
  // The pane rex-agents had started is closed, after the new one was up. What was said is as it was.
  assert.equal(moved.oldPane, "closed");
  assert.deepEqual(w.fake.closedBlocks, ["block:work"]);
  assert.equal(readFileSync(w.talk, "utf8"), before);
});

test("a person's pane is never closed by a move, and --keep leaves a started one open too", async () => {
  const person = await world();
  const moved = await person.move();
  assert.equal(moved.oldPane, "left_open");
  assert.match(moved.oldPaneNote!, /A person started it/);
  assert.deepEqual(person.fake.closedBlocks, []);
  assert.deepEqual(moved.to.aliases, ["billing"]);

  const kept = await world({ leased: true });
  assert.equal((await kept.move({ keep: true })).oldPane, "left_open");
  assert.deepEqual(kept.fake.closedBlocks, []);
});

test("a move that can't be proven safe opens nothing", async (t) => {
  const refused = async (name: string, arrange: (w: World) => void | Promise<void>, why: RegExp, extra: Record<string, unknown> = {}) => {
    await t.test(name, async () => {
      const w = await world({ leased: true });
      await arrange(w);
      await assert.rejects(w.move(extra), why);
      assert.equal(w.fake.opened.length, 0, "a pane was opened");
      assert.deepEqual(w.fake.closedBlocks, []);
      assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    });
  };
  await refused("somebody else is signed in on the account it would move to",
    (w) => writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } })),
    /signed in as an account without a name, not as the one recorded\. Nothing was changed\. Sign in there with the right account/);
  await refused("nobody is signed in there", (w) => rmSync(join(w.personal, ".claude.json")), /Nobody is signed in to claude for "personal"/);
  await refused("no such account", () => {}, /No claude account named "holiday".*Nothing was changed/, { account: "holiday" });
  await refused("it is already there", () => {}, /already on "company"\. Nothing was changed/, { account: "company" });
  await refused("it is working", (w) => { w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]); },
    /can't be moved now: it is working\. Move it when it waits for a prompt with nothing typed\. Nothing was changed/);
  await refused("something is typed there", (w) => { w.fake.screens.set("block:work", "● Done.\n❯ half a thought that was not sent\n"); },
    /something is typed there and not sent/);
  await refused("nothing was said there yet", (w) => rmSync(w.talk), /Nothing has been said in that pane yet/);
  await refused("the account keeps its conversations to itself", (w) => {
    rmSync(join(w.personal, "projects"));
    mkdirSync(join(w.personal, "projects"));
  }, /"personal" keeps its claude conversations to itself.*rex-agents account share personal\. Nothing was changed/);
  await refused("the conversation is kept where the other account can't reach", (w) => {
    const elsewhere = mkdtempSync(join(tmpdir(), "rex-agents-move-own-"));
    made.push(elsewhere);
    const file = join(elsewhere, `${OLD}.jsonl`);
    writeFileSync(file, readFileSync(w.talk));
    registerPaneSession({ blockId: "block:work", pid: process.pid, harness: "claude", sessionId: OLD, transcriptPath: file, cwd: w.cwd }, w.env);
  }, /which "personal" doesn't share/);
  await refused("its own record of its folder doesn't match where it is kept", (w) => {
    writeFileSync(w.talk, JSON.stringify({ type: "user", cwd: "/somewhere/else", message: { role: "user", content: "x" } }) + "\n");
  }, /Claude would not find it/);
  await t.test("the pane is on another Rex server", async () => {
    const w = await world({ leased: true });
    (w.fake as unknown as { server: string }).server = "another-machine";
    await assert.rejects(w.move(), /works on this machine only\. Accounts are folders on this machine\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("a harness that can't start as a copy", async () => {
    const w = await world();
    w.fake.processes.set("block:work", { foreground: { pid: process.pid, name: "pi", cwd: w.cwd } });
    w.fake.statuses.set("block:work", [{ state: "idle", app: "pi", owner: { pid: process.pid } }] as Osc7501Record[]);
    await assert.rejects(w.move({ target: "block:work" }), /can't be moved to another account: only Claude and Codex can start as a copy of a conversation\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
});

test("when the copy does not come up, the pane it came from is not touched", async (t) => {
  await t.test("the harness leaves at once", async () => {
    const w = await world({ leased: true });
    w.fake.onOpen = (block) => {
      w.fake.processes.set(block, { last_exit: 1 } as RexBlockProcess);
      w.fake.screens.set(block, "No conversation found with session ID\n");
    };
    await assert.rejects(w.move(), /could not be opened on "personal": Spawned Claude Code pane \(block:new1\) exited immediately with status 1\. The pane it was moving from was not touched\. The new tab block:new1 is closed\./);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"], "only the new pane is closed");
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.equal(readAccountBinding("block:new1", w.env).state, "none");
  });
  await t.test("the harness comes up and leaves a moment later", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      setTimeout(() => w.fake.processes.set(block, { last_exit: 1 } as RexBlockProcess), 700);
    };
    await assert.rejects(w.move({ settleMs: 1500 }), /left right after opening the conversation on "personal" \(status 1\)\. The pane it was moving from was not touched/);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });
  await t.test("it stops at a question", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      w.fake.statuses.set(block, [{ state: "blocked", kind: "permission", message: "Trust this folder?", app: "claude-code", owner: { pid: (w.fake.processes.get(block)!.foreground as { pid: number }).pid } }] as unknown as Osc7501Record[]);
    };
    await assert.rejects(w.move(), /could not be opened on "personal".*was not touched/s);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
  });
  await t.test("something is said in the old pane while the copy opens", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      appendFileSync(w.talk, JSON.stringify({ type: "user", message: { role: "user", content: "one more thing" } }) + "\n");
    };
    await assert.rejects(w.move(), /changed meanwhile: something was said there while the copy was opening\. The copy would not have all of it\. The pane it was moving from was not touched/);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.match(readFileSync(w.talk, "utf8"), /one more thing/);
  });
  await t.test("the old pane starts working while the copy opens", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    };
    await assert.rejects(w.move(), /changed meanwhile: it is working/);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
  });
});

test("a copy of a conversation is a conversation of its own, in the command and when it is read back", () => {
  const registry = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const bin = () => ({ executable: "/opt/bin/harness", prefixArgs: [] as string[], source: "path" as const });
  const claude = { ...registry.get("claude")!, resolveBinary: bin };
  const plan = claude.buildInteractiveLaunch.call(claude, { cwd: "/work/shop-api", permissionProfile: "read-only", subagentPolicy: "allow", forkOf: OLD });
  assert.deepEqual(plan.command.slice(0, 5), ["/opt/bin/harness", "--resume", OLD, "--fork-session", "--session-id"]);
  assert.equal(plan.command[5], plan.sessionUuid);
  assert.notEqual(plan.sessionUuid, OLD);
  // Read back from a running pane, it is the copy's id. The one it resumes is the one it was copied from.
  assert.equal(extractResumeUuidFromCommand(plan.command), plan.sessionUuid);
  assert.equal(extractResumeUuidFromCommand(["claude", "--resume", OLD, "--fork-session"]), undefined);
  assert.equal(extractResumeUuidFromCommand(["claude", `--resume=${OLD}`, "--fork-session", `--session-id=${plan.sessionUuid}`]), plan.sessionUuid);
  assert.equal(extractResumeUuidFromCommand(["claude", "--resume", OLD]), OLD);
  // Without a copy, the command is what it always was.
  const usual = claude.buildInteractiveLaunch.call(claude, { cwd: "/work/shop-api", permissionProfile: "read-only", subagentPolicy: "allow" });
  assert.equal(usual.command.includes("--resume"), false);

  const codex = { ...registry.get("codex")!, resolveBinary: bin };
  const forked = codex.buildInteractiveLaunch.call(codex, { cwd: "/work/shop-api", permissionProfile: "read-only", subagentPolicy: "allow", forkOf: OLD });
  assert.deepEqual(forked.command.slice(0, 2), ["/opt/bin/harness", "fork"]);
  assert.equal(forked.command.at(-1), OLD);
  assert.deepEqual(forked.command.slice(forked.command.indexOf("-C"), forked.command.indexOf("-C") + 2), ["-C", "/work/shop-api"]);
  assert.equal(codex.buildInteractiveLaunch.call(codex, { cwd: "/work/shop-api", permissionProfile: "read-only", subagentPolicy: "allow" }).command.includes("fork"), false);
});

test("a conversation says itself which folder it was started in", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-cwd-"));
  made.push(dir);
  const write = (name: string, lines: unknown[]) => {
    writeFileSync(join(dir, name), lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
    return join(dir, name);
  };
  assert.equal(conversationCwd(write("claude.jsonl", [{ type: "summary" }, { type: "user", cwd: "/work/shop-api" }])), "/work/shop-api");
  assert.equal(conversationCwd(write("codex.jsonl", [{ type: "session_meta", payload: { id: "x", cwd: "/work/ledger" } }])), "/work/ledger");
  assert.equal(conversationCwd(write("torn.jsonl", ["{half", { type: "user", cwd: "/work/after" }])), "/work/after");
  assert.equal(conversationCwd(write("none.jsonl", [{ type: "user" }])), null);
  assert.equal(conversationCwd(join(dir, "missing.jsonl")), null);
  assert.equal(existsSync(join(dir, "missing.jsonl")), false);
});

test("the command takes a pane and an account, and nothing it doesn't know", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-cli-"));
  made.push(dir);
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[]) => spawnSync(process.execPath, [cli, "account", "move", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".data"), REX_AGENTS_STATE_DIR: join(dir, "state") } });
  for (const args of [[], ["@billing"], ["@billing", "personal", "extra"]]) {
    const out = run(args);
    assert.equal(out.status, 1, args.join(" "));
    assert.match(out.stderr, /account move takes the pane and the account: rex-agents account move TARGET NAME\. Nothing was changed/);
  }
  assert.match(run(["@billing", "personal", "--usual"]).stderr, /account move doesn't take --usual\. Nothing was changed/);
  assert.match(run(["@billing", "personal", "--label", "x"]).stderr, /account move doesn't take --label/);
  assert.match(run(["@billing", "personal", "--host", "another-machine"]).stderr, /Flag --host is not supported by `account`/);
  const help = spawnSync(process.execPath, [cli, "help", "account"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } });
  assert.match(help.stdout, /move TARGET NAME: continue a Claude or Codex conversation on another account/);
  assert.match(help.stdout, /share NAME: says what each folder shares/);
});

test("an agent moves its own conversation only where the person allowed it, and only once it rests", async (t) => {
  const own = async () => {
    const w = await world();
    // The pane that asks is the pane that moves.
    w.env.REX_BLOCK = "block:work";
    return w;
  };
  // A stand-in for the command the waiter is started with: it writes down what it was given.
  const recorder = (dir: string) => {
    const file = join(dir, "waiter.mjs");
    writeFileSync(file, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "waiter.json"))}, JSON.stringify({ argv: process.argv.slice(2), block: process.env.REX_BLOCK ?? null, home: process.env.HOME }));`);
    return file;
  };

  await t.test("not without the person's word", async () => {
    const w = await own();
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }),
      /"personal" is not marked as an account that takes over, so an agent may not move itself there on its own\. Ask the user\. They allow it once with: rex-agents account takeover personal on\. Nothing was changed/);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "holiday", cli: recorder(w.env.HOME!), env: w.env }), /No account named "holiday"/);
    assert.equal(existsSync(join(w.env.HOME!, "waiter.json")), false);
    assert.equal(readMoveStatus("block:work", w.env), null);
  });

  await t.test("what can never work is said at once, not by the waiter", async () => {
    const w = await own();
    setTakesOver("personal", true, w.env);
    setTakesOver("company", true, w.env);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "company", cli: recorder(w.env.HOME!), env: w.env }), /already on "company"/);
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }), /not as the one recorded\. Nothing was changed\./);
    assert.equal(existsSync(join(w.env.HOME!, "waiter.json")), false);
  });

  await t.test("allowed, it leaves a waiter behind that is nobody's pane", async () => {
    const w = await own();
    setTakesOver("personal", true, w.env);
    // The agent asks while it works: that is no reason to refuse, the waiter waits.
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", then: "Go on with the webhook tests.", waitSeconds: 600, cli: recorder(w.env.HOME!), env: w.env });
    assert.equal(queued.blockId, "block:work");
    assert.equal(queued.waitSeconds, 600);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "waiting");
    const record = join(w.env.HOME!, "waiter.json");
    for (let i = 0; i < 100 && !existsSync(record); i++) await new Promise((done) => setTimeout(done, 50));
    const seen = JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; block: string | null; home: string };
    assert.deepEqual(seen.argv.slice(0, 7), ["account", "move", "block:work", "personal", "--waiter", "--wait", "600"]);
    assert.equal(seen.argv[7], "--then-file");
    assert.equal(readFileSync(seen.argv[8]!, "utf8"), "Go on with the webhook tests.");
    assert.equal(seen.block, null, "the waiter must not take the pane for its caller");
    assert.equal(seen.home, w.env.HOME);
    assert.equal(w.fake.opened.length, 0, "asking opens nothing");
  });

  await t.test("the waiter moves it when the pane has rested, and tells the new tab what to go on with", async () => {
    const w = await own();
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    setTimeout(() => w.fake.statuses.set("block:work", [{ state: "idle", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]), 400);
    delete w.env.REX_BLOCK;
    const moved = await waitAndMove(w.rex, w.registry, { target: "block:work", account: "personal", self: true, waitSeconds: 30, pollMs: 60, settleMs: 20, then: "Go on with the webhook tests.", env: w.env });
    assert.equal(moved.to.blockId, "block:new1");
    assert.equal(moved.oldPane, "left_open");
    assert.equal(moved.told, true);
    assert.deepEqual(w.fake.typed, [{ block: "block:new1", text: "Go on with the webhook tests." }]);
    assert.equal(w.fake.opened.length, 1);
    const status = readMoveStatus("block:work", w.env)!;
    assert.equal(status.state, "moved");
    assert.equal(status.to, "block:new1");
  });

  await t.test("a pane that never rests is not moved, and that is written down", async () => {
    const w = await own();
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    delete w.env.REX_BLOCK;
    await assert.rejects(waitAndMove(w.rex, w.registry, { target: "block:work", account: "personal", self: true, waitSeconds: 0.4, pollMs: 60, env: w.env }), /did not come to rest/);
    assert.equal(w.fake.opened.length, 0);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "gave_up");
  });

  await t.test("quiet for one look is not rest: something said in between starts the wait again", async () => {
    const w = await own();
    delete w.env.REX_BLOCK;
    let said = 0;
    const talking = setInterval(() => {
      if (said++ < 4) appendFileSync(w.talk, JSON.stringify({ type: "user", message: { role: "user", content: `more ${said}` } }) + "\n");
    }, 50);
    t.after(() => clearInterval(talking));
    const started = Date.now();
    await waitAndMove(w.rex, w.registry, { target: "block:work", account: "personal", self: true, waitSeconds: 30, pollMs: 80, settleMs: 20, env: w.env });
    assert.ok(Date.now() - started >= 200, "it moved while the conversation was still being written");
    assert.match(readFileSync(w.talk, "utf8"), /more 4/);
    // And it opened one tab, once: not a tab at every quiet look, closed again when the next line came.
    assert.equal(w.fake.opened.length, 1);
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("what goes wrong for good while it waits stops the waiter, in words", async () => {
    const w = await own();
    delete w.env.REX_BLOCK;
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
    await assert.rejects(waitAndMove(w.rex, w.registry, { target: "block:work", account: "personal", self: true, waitSeconds: 30, pollMs: 40, settleMs: 20, env: w.env }), /not as the one recorded/);
    assert.equal(w.fake.opened.length, 0);
    const status = readMoveStatus("block:work", w.env)!;
    assert.equal(status.state, "failed");
    assert.match(String(status.why), /not as the one recorded/);
  });

  await t.test("by name, one's own pane is still refused", async () => {
    const w = await own();
    await assert.rejects(moveToAccount(w.rex, w.registry, { target: "block:work", account: "personal", env: w.env }), /own pane/);
    assert.equal(w.fake.opened.length, 0);
  });
});

test("what the review of the move found stays found", async (t) => {
  await t.test("a tab that is up and shows no sign of the conversation is handed nothing", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      // It runs and waits for a prompt, and says nothing about which conversation it holds.
      w.fake.resumes.delete(block);
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.match(moved.oldPaneNote!, /nothing shows that it holds the conversation, so nothing was handed over to it\. Look at block:new1/);
    assert.deepEqual(moved.to.aliases, []);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.deepEqual(w.fake.closedBlocks, [], "neither pane is closed: a person looks");
  });
  await t.test("a conversation known only from the screen is not moved", async () => {
    const w = await world({ leased: true });
    const registry = new AdapterRegistry(w.registry.list().map((one) => ({ ...one, resolveTranscript: () => ({ adapterId: one.id, status: "ready" as const, confidence: "exact" as const, evidence: "tui_footer_thread_uuid", sessionId: OLD, path: w.talk }) })));
    await assert.rejects(moveToAccount(w.rex, registry, { target: "@billing", account: "personal", env: w.env }), /known only from what its screen shows, and a screen can show another conversation's id\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("the account it moves to is looked at again before anything is handed over", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
    };
    await assert.rejects(w.move(), /The sign-in or the settings of "personal" changed while the copy was opening\. The pane it was moving from was not touched\. The new tab block:new1 is closed/);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });
  await t.test("another program in the new tab than the one that was started is not the copy", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      setTimeout(() => {
        const pid = w.stand();
        w.fake.processes.set(block, { foreground: { pid, name: "claude", cwd: w.cwd } });
        w.fake.statuses.set(block, [{ state: "idle", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
      }, 700);
    };
    await assert.rejects(w.move({ settleMs: 1200 }), /Another program runs in the new tab than the one that was started there/);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });
  await t.test("a pane restarted by hand is a person's: its old lease and record say nothing about it", async () => {
    const w = await world();
    const other = w.stand();
    // The lease and the record are about a program that is gone. Another one runs in the pane now.
    const { leaseId } = await createPreSpawnLease({ hostId: "host-local", serverInstanceId: "instance-1", sessionId: "session:1", harness: "claude", cwd: w.cwd, ephemeral: false, account: "company", ownerBlockId: "block:caller", permissionProfile: "dangerous" }, w.env);
    await updateLease(leaseId, { status: "active", blockId: "block:work", spawnedPid: other, spawnedStartSig: getProcessStartSignature(other) }, w.env);
    writeAccountBinding({ blockId: "block:work", harness: "claude", account: "personal", folder: w.personal, usual: false, identity: "org-personal", unchecked: false, pid: other }, w.env);
    const moved = await w.move();
    // Not "already on personal" because of a record about another program, and not closed because of its lease.
    assert.equal(moved.oldPane, "left_open");
    assert.match(moved.oldPaneNote!, /A person started it/);
    assert.deepEqual(w.fake.closedBlocks, []);
    // And none of the old program's permissions: the copy starts with the usual ones.
    assert.equal(w.fake.opened[0]!.command.some((word) => /dangerous|bypass/i.test(word)), false, w.fake.opened[0]!.command.join(" "));
  });
  await t.test("a Claude pane that works elsewhere than where its conversation is kept is not moved", async () => {
    const w = await world({ leased: true });
    const elsewhere = mkdtempSync(join(tmpdir(), "rex-agents-move-elsewhere-"));
    made.push(elsewhere);
    w.fake.processes.set("block:work", { foreground: { pid: process.pid, name: "claude", cwd: elsewhere } });
    await assert.rejects(w.move({ allowCrossRepo: true }), /That pane works in .*rex-agents-move-elsewhere-.*, and its conversation is kept for .*Claude would not find it from there\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("a lease that was named is the lease that counts, also for a pane named by its alias", async () => {
    const w = await world({ leased: true });
    await assert.rejects(w.move({ leaseId: "not-its-lease" }), /not under the lease not-its-lease\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("a tab somebody began to type in is not closed when a move is undone", async () => {
    const w = await world({ leased: true });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      appendFileSync(w.talk, JSON.stringify({ type: "user", message: { role: "user", content: "one more thing" } }) + "\n");
      setTimeout(() => w.fake.screens.set(block, "● Done.\n❯ wait, before you go on\n"), 600);
    };
    await assert.rejects(w.move({ settleMs: 1000 }), /Something is typed in the new tab block:new1 and not sent, so it was left open\. Close it yourself/);
    assert.deepEqual(w.fake.closedBlocks, []);
  });
  await t.test("the way out that a move doesn't have is not offered", async () => {
    const w = await world({ leased: true });
    rmSync(join(w.personal, ".claude.json"));
    await assert.rejects(w.move(), (err: Error) => !/--as-is/.test(err.message) && /Nothing was changed/.test(err.message));
  });
});
