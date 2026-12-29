import "./support/own-home.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { extractResumeUuidFromCommand } from "../src/adapters/claude.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { addAccount, adoptAccount, getAccountHome, getAccountsPath } from "../src/core/accounts.js";
import { conversationCwd, moveToAccount, queueSelfMove, readMoveStatus, waitAndMove } from "../src/core/move.js";
import { readdirSync, statSync, utimesSync } from "node:fs";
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
  onList?: () => void;
  listBlocks(): RexBlockSummary[] {
    this.onList?.();
    return this.blocks.filter((one) => !this.closedBlocks.includes(one.block_id));
  }
  getBlockProcess(blockId: string): RexBlockProcess { return this.processes.get(blockId) ?? {}; }
  getBlockProgramStatus(blockId: string): Osc7501Record[] { return this.statuses.get(blockId) ?? []; }
  resumes = new Map<string, RexResumeRecord[]>();
  getBlockResumeRecords(blockId: string): RexResumeRecord[] { return this.resumes.get(blockId) ?? []; }
  getBlockTitle(): string { return ""; }
  getBlockModes(): RexBlockModes { return { screen: "primary" } as RexBlockModes; }
  onCapture?: (block: string) => void;
  captureBlock(blockId: string): string {
    const screen = this.screens.get(blockId) ?? "";
    this.onCapture?.(blockId);
    return screen;
  }
  typed: { block: string; text: string }[] = [];
  /** The text stands in the input box, and Enter was not pressed yet. */
  onPaste?: () => void;
  /** What a pane does with a paste: it shows it in its input, and takes it when Enter is allowed. */
  async submitText(block: string, text: string, delivery: { confirmPaste: () => Promise<void> }): Promise<void> {
    const before = this.screens.get(block) ?? "";
    // Claude's input box stands between two rules. Where a test drew one, the text goes into it.
    const boxed = /\n❯ \n(─{5,}\n)/;
    this.screens.set(block, boxed.test(before) ? before.replace(boxed, (_all, rule: string) => `\n❯ ${text}\n${rule}`) : before.replace(/❯ \n$/, `❯ ${text}\n`));
    this.onPaste?.();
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
  /** Keys pressed in a pane, one at a time: only ever in a tab the move itself opened. */
  keys: { block: string; key: string }[] = [];
  onKey?: (block: string, key: string) => void;
  sendKey(_session: string, block: string, key: string): void {
    this.keys.push({ block, key });
    this.onKey?.(block, key);
  }
  /** The screen as the terminal drew it, where a test says how: faint letters are not in the plain one. */
  styled = new Map<string, string>();
  captureBlockStyled(blockId: string): string { return this.styled.get(blockId) ?? ""; }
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
    // As Claude draws it: what was said, then the input box between two rules, then its footer.
    const rule = "─".repeat(40);
    fake.screens.set(block, `❯ Fix the billing webhook\n● Done.\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`);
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
  const moved = await w.move({ close: true });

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
  // The old tab stays, so the new one says which account it is on.
  assert.equal(name, "Billing fix (personal)");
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
  // Asked to, the pane rex-agents had started is closed, after the new one was up. What was said is as it was.
  assert.equal(moved.oldPane, "closed");
  assert.deepEqual(w.fake.closedBlocks, ["block:work"]);
  assert.equal(readFileSync(w.talk, "utf8"), before);
});

test("the pane it came from stays open as the way back, and a person's pane is never closed", async () => {
  // Whether the copy's first reply works is known only after it. So nothing is closed unless that was asked.
  const started = await world({ leased: true });
  const kept = await started.move();
  assert.equal(kept.oldPane, "left_open");
  assert.match(kept.oldPaneNote!, /Close it once the copy has answered: rex-agents close block:work\. Until then it is the way back/);
  assert.deepEqual(started.fake.closedBlocks, []);
  assert.deepEqual(kept.to.aliases, ["billing"]);

  const person = await world();
  const moved = await person.move({ close: true });
  assert.equal(moved.oldPane, "left_open");
  assert.match(moved.oldPaneNote!, /A person started it/);
  assert.deepEqual(person.fake.closedBlocks, []);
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
    await assert.rejects(w.move(), /could not be opened on "personal": Spawned Claude Code pane \(block:new1\) exited with status 1 right after it started\. The pane it was moving from was not touched\. The new tab block:new1 is closed\./);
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
  // A stand-in for the command the waiter is started with: it writes down what it was given, and stays a moment.
  const recorder = (dir: string) => {
    const file = join(dir, "waiter.mjs");
    writeFileSync(file, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "waiter.json"))}, JSON.stringify({ argv: process.argv.slice(2), block: process.env.REX_BLOCK ?? null, home: process.env.HOME })); setTimeout(() => {}, 1200);`);
    return file;
  };
  // The agent asks. From then on it is the waiter that acts, and the waiter is nobody's pane.
  const ask = (w: World, extra: Record<string, unknown> = {}) => {
    setTakesOver("personal", true, w.env);
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env, ...extra });
    delete w.env.REX_BLOCK;
    return queued;
  };
  const wait = (w: World, id: string, extra: Record<string, unknown> = {}) =>
    waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env, ...extra });
  const moves = (w: World) => join(w.env.REX_AGENTS_STATE_DIR!, "moves");
  const leftovers = (w: World) => readdirSync(moves(w)).filter((name) => /request|then/.test(name));

  await t.test("not without the person's word", async () => {
    const w = await own();
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }),
      /"personal" is not marked as an account that takes over, so an agent may not move itself there on its own\. Ask the user\. They allow it themselves, in a terminal, with: rex-agents account takeover personal on\. Nothing was changed/);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "holiday", cli: recorder(w.env.HOME!), env: w.env }), /No account named "holiday"/);
    assert.equal(existsSync(join(w.env.HOME!, "waiter.json")), false);
    assert.equal(readMoveStatus("block:work", w.env), null);
  });

  await t.test("what can never work is said at once, not by the waiter", async () => {
    const w = await own();
    setTakesOver("personal", true, w.env);
    setTakesOver("company", true, w.env);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "company", cli: recorder(w.env.HOME!), env: w.env }), /already on "company"/);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", waitSeconds: Number("10m"), cli: recorder(w.env.HOME!), env: w.env }), /--wait is a number of seconds between 30 and 21600/);
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", waitSeconds: 5, cli: recorder(w.env.HOME!), env: w.env }), /--wait is a number of seconds/);
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }), /not as the one recorded\. Nothing was changed\./);
    assert.equal(existsSync(join(w.env.HOME!, "waiter.json")), false);
    assert.deepEqual(existsSync(moves(w)) ? leftovers(w) : [], []);
  });

  await t.test("allowed, it leaves one waiter behind that is nobody's pane, for one request", async () => {
    const w = await own();
    setTakesOver("personal", true, w.env);
    // The agent asks while it works: that is no reason to refuse, the waiter waits.
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", then: "Go on with the webhook tests.", waitSeconds: 600, cli: recorder(w.env.HOME!), env: w.env });
    assert.equal(queued.blockId, "block:work");
    assert.equal(queued.waitSeconds, 600);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "waiting");
    // Asked again while that waiter runs, as after an answer that was not understood: no second waiter.
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", then: "Something else.", cli: recorder(w.env.HOME!), env: w.env }), /A move of this pane to "personal" is already waiting/);
    const record = join(w.env.HOME!, "waiter.json");
    for (let i = 0; i < 100 && !existsSync(record); i++) await new Promise((done) => setTimeout(done, 50));
    const seen = JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; block: string | null; home: string };
    // The waiter is told which request is its own, and nothing else: not the account, not the text.
    assert.deepEqual(seen.argv, ["account", "move", "--waiter", "block:work", "--request", queued.id]);
    assert.equal(seen.block, null, "the waiter must not take the pane for its caller");
    assert.equal(seen.home, w.env.HOME);
    assert.equal(w.fake.opened.length, 0, "asking opens nothing");
    // What to go on with is kept for that one request, readable by its owner only.
    const texts = readdirSync(moves(w)).filter((name) => name.endsWith(".then.txt"));
    assert.equal(texts.length, 1);
    assert.equal(readFileSync(join(moves(w), texts[0]!), "utf8"), "Go on with the webhook tests.");
    assert.equal(statSync(join(moves(w), texts[0]!)).mode & 0o777, 0o600);
    // The waiter is gone and nothing was moved: "waiting" would be a lie, and a new move may be asked for.
    await new Promise((done) => setTimeout(done, 1600));
    const after = readMoveStatus("block:work", w.env)!;
    assert.equal(after.state, "failed");
    assert.match(String(after.why), /The waiter that was to move it is gone, so nothing was moved/);
    assert.equal(queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }).blockId, "block:work");
  });

  await t.test("the waiter moves it when the pane has rested, and tells the new tab what to go on with", async () => {
    const w = await own();
    const queued = ask(w, { then: "Go on with the webhook tests." });
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    setTimeout(() => w.fake.statuses.set("block:work", [{ state: "idle", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]), 400);
    const moved = await wait(w, queued.id);
    assert.equal(moved.to.blockId, "block:new1");
    assert.equal(moved.oldPane, "left_open");
    assert.equal(moved.told, true);
    assert.deepEqual(w.fake.typed, [{ block: "block:new1", text: "Go on with the webhook tests." }]);
    assert.equal(w.fake.opened.length, 1);
    const status = readMoveStatus("block:work", w.env)!;
    assert.equal(status.state, "moved");
    assert.equal(status.to, "block:new1");
    // The request was used up, and what the agent wrote is not kept.
    assert.deepEqual(leftovers(w), []);
    await assert.rejects(wait(w, queued.id), /A waiter runs only for a move that was asked for/);
    assert.equal(w.fake.opened.length, 1);

    // Where it arrived, it stays: the agent there does not move it on or back on its own.
    setTakesOver("company", true, w.env);
    w.env.REX_BLOCK = "block:new1";
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "company", cli: recorder(w.env.HOME!), ownPane: () => true, env: w.env }),
      /This conversation was moved here 1 minutes ago, from "company"\. It is not moved on or back on its own: tell the user that this account is running out too\. Nothing was changed/);
  });

  await t.test("a waiter without a request of its own does nothing", async () => {
    const w = await own();
    setTakesOver("personal", true, w.env);
    delete w.env.REX_BLOCK;
    await assert.rejects(wait(w, "made-up"), /A waiter runs only for a move that was asked for with: rex-agents account move --self NAME\. Nothing was changed/);
    // Nor for a request that is another waiter's.
    const other = await own();
    ask(other);
    await assert.rejects(wait(other, "not-this-one"), /A waiter runs only for a move that was asked for/);
    assert.equal(other.fake.opened.length, 0);
  });

  await t.test("the person takes the word back while it waits: nothing moves", async () => {
    const w = await own();
    const queued = ask(w);
    setTakesOver("personal", false, w.env);
    await assert.rejects(wait(w, queued.id), /not marked as an account that takes over/);
    assert.equal(w.fake.opened.length, 0);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "failed");
    assert.deepEqual(leftovers(w), []);
  });

  await t.test("the account is another sign-in than when the move was asked for: nothing moves", async () => {
    const w = await own();
    const queued = ask(w);
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-holiday" } }));
    adoptAccount("personal", ["claude"], w.env);
    // Another sign-in under the name is not the one the person allowed.
    await assert.rejects(wait(w, queued.id), /not marked as an account that takes over/);
    // And allowed again, it is still not the account this move was asked for.
    const again = await own();
    const second = ask(again);
    writeFileSync(join(again.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-holiday" } }));
    adoptAccount("personal", ["claude"], again.env);
    setTakesOver("personal", true, again.env);
    await assert.rejects(wait(again, second.id), /"personal" is another folder or another sign-in than when this move was asked for/);
    assert.equal(again.fake.opened.length + w.fake.opened.length, 0);
  });

  await t.test("another conversation or another program in that pane later is not the one to move", async () => {
    const other = "99999999-2222-4333-8444-555555555555";
    const w = await own();
    const queued = ask(w, { then: "Go on with the webhook tests." });
    // The person opens another conversation in that pane before it rests.
    const file = join(w.talk, "..", `${other}.jsonl`);
    writeFileSync(file, readFileSync(w.talk, "utf8"));
    registerPaneSession({ blockId: "block:work", pid: process.pid, harness: "claude", sessionId: other, transcriptPath: file, cwd: w.cwd }, w.env);
    await assert.rejects(wait(w, queued.id), /Another program or another conversation runs in that pane than the one this move was asked for\. Nothing was moved/);
    assert.equal(w.fake.opened.length, 0);
    assert.deepEqual(w.fake.typed, []);
    assert.deepEqual(leftovers(w), []);

    const restarted = await own();
    const asked = ask(restarted);
    const pid = restarted.stand();
    restarted.fake.processes.set("block:work", { foreground: { pid, name: "claude", cwd: restarted.cwd } });
    restarted.fake.statuses.set("block:work", [{ state: "idle", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
    registerPaneSession({ blockId: "block:work", pid, harness: "claude", sessionId: OLD, transcriptPath: restarted.talk, cwd: restarted.cwd }, restarted.env);
    await assert.rejects(wait(restarted, asked.id), /Another program or another conversation/);
    assert.equal(restarted.fake.opened.length, 0);
  });

  await t.test("a pane that never rests is not moved, and that is written down", async () => {
    const w = await own();
    const queued = ask(w);
    w.fake.statuses.set("block:work", [{ state: "working", app: "claude-code", owner: { pid: process.pid } }] as Osc7501Record[]);
    const path = join(moves(w), "block_work.request.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), deadline: Date.now() + 400 }));
    await assert.rejects(wait(w, queued.id), /did not come to rest in time, so nothing was moved/);
    assert.equal(w.fake.opened.length, 0);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "gave_up");
    assert.deepEqual(leftovers(w), []);
  });

  await t.test("quiet for one look is not rest: something said in between starts the wait again", async () => {
    const w = await own();
    const queued = ask(w);
    let said = 0;
    const talking = setInterval(() => {
      // The agent goes on writing its own answer for a while.
      if (said++ < 4) appendFileSync(w.talk, JSON.stringify({ type: "assistant", cwd: w.cwd, message: { role: "assistant", content: [{ type: "text", text: `more ${said}` }] } }) + "\n");
    }, 50);
    t.after(() => clearInterval(talking));
    const started = Date.now();
    await wait(w, queued.id, { pollMs: 80 });
    assert.ok(Date.now() - started >= 200, "it moved while the conversation was still being written");
    assert.match(readFileSync(w.talk, "utf8"), /more 4/);
    // And it opened one tab, once: not a tab at every quiet look, closed again when the next line came.
    assert.equal(w.fake.opened.length, 1);
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("something said in the old tab after the copy was made: the copy is not told to go on", async () => {
    const w = await own();
    const queued = ask(w, { then: "Go on with the webhook tests." });
    // The last look at the old pane has passed. Then the person types one more thing there.
    w.fake.onCapture = (block) => {
      if (block === "block:work" && w.fake.opened.length === 1 && !readFileSync(w.talk, "utf8").includes("one more thing")) {
        appendFileSync(w.talk, JSON.stringify({ type: "user", message: { role: "user", content: "one more thing" } }) + "\n");
      }
    };
    const moved = await wait(w, queued.id);
    assert.equal(moved.diverged, true);
    assert.equal(moved.told, false);
    assert.match(moved.oldPaneNote!, /Something was said there after the copy was made, and that is not in the copy/);
    assert.deepEqual(w.fake.typed, [], "two agents would go on from two different points");
    assert.equal(readMoveStatus("block:work", w.env)!.state, "diverged");
  });

  await t.test("what to go on with is typed only into the copy, while it waits with nothing typed", async () => {
    for (const spoil of ["draft", "busy", "restarted", "signed-out"] as const) {
      const w = await own();
      const queued = ask(w, { then: "Go on with the webhook tests." });
      const up = w.fake.onOpen!;
      w.fake.onOpen = (block, command) => {
        up(block, command);
        // Somebody began to type in the new tab while it came up.
        if (spoil === "draft") w.fake.screens.set(block, "● Done.\n❯ wait, I am typing here\n");
        // Or: the copy is shown and handed over, and then, before the text is typed, something changes there.
        let done = false;
        w.fake.onCapture = (seen) => {
          if (done || seen !== block || listPaneAliases({ blockId: block }, w.env).length === 0) return;
          done = true;
          if (spoil === "busy") w.fake.statuses.set(block, [{ state: "working", app: "claude-code", owner: { pid: (w.fake.processes.get(block)!.foreground as { pid: number }).pid } }] as Osc7501Record[]);
          if (spoil === "restarted") {
            const pid = w.stand();
            w.fake.processes.set(block, { foreground: { pid, name: "claude", cwd: w.cwd } });
            w.fake.statuses.set(block, [{ state: "idle", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
          }
          if (spoil === "signed-out") writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
        };
      };
      const moved = await wait(w, queued.id);
      assert.equal(moved.verified, true, spoil);
      assert.equal(moved.told, false, spoil);
      assert.deepEqual(w.fake.typed, [], spoil);
      assert.match(moved.toldNote!, { draft: /something is typed in the new tab already/, busy: /busy or waits at a question/, restarted: /another program runs in the new tab now/, "signed-out": /signed in as somebody else|no longer signed in/ }[spoil], spoil);
      assert.equal(readMoveStatus("block:work", w.env)!.told, false);
    }
  });

  await t.test("what goes wrong for good while it waits stops the waiter, in words", async () => {
    const w = await own();
    const queued = ask(w);
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-somebody" } }));
    await assert.rejects(wait(w, queued.id), /not as the one recorded/);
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

const CHILD = "22222222-3333-4444-8555-666666666666";

/** The same for Codex: a pane whose conversation is a rollout file in the usual folder's sessions. */
async function codexWorld(): Promise<{ fake: FakeRex; env: NodeJS.ProcessEnv; cwd: string; talk: string; personal: string; day: string; move: (extra?: Record<string, unknown>) => ReturnType<typeof moveToAccount> }> {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-codex-"));
  made.push(dir);
  const cwd = process.cwd();
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local", "share"), REX_AGENTS_STATE_DIR: join(dir, "state"), REX_BLOCK: "block:caller" };
  const now = new Date();
  const day = join(dir, ".codex", "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  mkdirSync(day, { recursive: true });
  writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-company" } }));
  const talk = join(day, `rollout-2026-01-01T00-00-00-${OLD}.jsonl`);
  writeFileSync(talk, JSON.stringify({ type: "session_meta", payload: { id: OLD, cwd } }) + "\n" + JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the billing webhook" }] } }) + "\n");
  addAccount("company", { usual: true, harnesses: ["codex"] }, env);
  addAccount("personal", { harnesses: ["codex"] }, env);
  const personal = getAccountHome("codex", "personal", env);
  writeFileSync(join(personal, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-personal" } }));
  adoptAccount("personal", ["codex"], env);

  const fake = new FakeRex();
  fake.blocks = [
    { block_id: "block:caller", window_id: "window:caller", creator_name: "com.superlogical.terminal" },
    { block_id: "block:work", window_id: "window:work", creator_name: "com.superlogical.terminal" },
  ] as RexBlockSummary[];
  fake.processes.set("block:caller", { foreground: { pid: process.ppid, name: "zsh", cwd } });
  // Codex on Linux shows nobody its folder.
  fake.processes.set("block:work", { foreground: { pid: process.pid, name: "codex" } });
  fake.statuses.set("block:work", [{ state: "idle", app: "codex", owner: { pid: process.pid } }] as Osc7501Record[]);
  fake.screens.set("block:work", "• Done.\n› Ask Codex to do anything\n");
  registerPaneSession({ blockId: "block:work", pid: process.pid, harness: "codex", sessionId: OLD, transcriptPath: talk, cwd }, env);
  writeAccountBinding({ blockId: "block:work", harness: "codex", account: "company", folder: join(dir, ".codex"), usual: true, identity: "acct-company", unchecked: false, pid: process.pid }, env);
  await setPaneAlias({ alias: "billing", blockId: "block:work", serverInstanceId: "instance-1", hostId: "host-local", harness: "codex" }, env);
  const { leaseId } = await createPreSpawnLease({ hostId: "host-local", serverInstanceId: "instance-1", sessionId: "session:1", harness: "codex", cwd, ephemeral: false, account: "company", ownerBlockId: "block:caller" }, env);
  await updateLease(leaseId, { status: "active", blockId: "block:work", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) }, env);
  const real = new AdapterRegistry(undefined, { loadUserDeclarative: false });
  const registry = new AdapterRegistry(real.list().map((one) => ({ ...one, resolveBinary: () => ({ executable: process.execPath, prefixArgs: [], source: "path" as const }) })));
  const move = (extra: Record<string, unknown> = {}) => moveToAccount(fake as unknown as RexClient, registry, { target: "@billing", account: "personal", settleMs: 20, bootTimeoutMs: 8000, env, ...extra });
  return { fake, env, cwd, talk, personal, day, move };
}

test("a Codex conversation moves by the copy that Codex itself writes down, never by what a screen says", async (t) => {
  const up = (w: Awaited<ReturnType<typeof codexWorld>>, writes: boolean, screen = "› Ask Codex to do anything\n") => {
    w.fake.onOpen = (block) => {
      const child = spawn("sleep", ["120"], { stdio: "ignore" });
      child.unref();
      children.push(child);
      w.fake.processes.set(block, { foreground: { pid: child.pid!, name: "codex" } });
      w.fake.statuses.set(block, [{ state: "idle", app: "codex", owner: { pid: child.pid! } }] as Osc7501Record[]);
      w.fake.screens.set(block, screen);
      // Codex writes the copy down at once, under an id of its own, with what it was copied from.
      if (writes) writeFileSync(join(w.day, `rollout-2026-01-01T00-00-05-${CHILD}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: CHILD, cwd: w.cwd, forked_from_id: OLD } }) + "\n");
    };
  };

  await t.test("found by its alias though its folder is hidden, and proven by the copy's own file", async () => {
    const w = await codexWorld();
    // A long conversation: what the copy says about itself has long scrolled off its screen.
    up(w, true, "…the last lines of a long answer…\n› Ask Codex to do anything\n");
    const before = readFileSync(w.talk, "utf8");
    const moved = await w.move();
    const { command, cwd } = w.fake.opened[0]!;
    assert.ok(command.includes(`CODEX_HOME=${w.personal}`), command.join(" "));
    assert.equal(command[command.indexOf(process.execPath) + 1], "fork");
    assert.equal(command.at(-1), OLD);
    assert.equal(cwd, w.cwd);
    assert.equal(moved.verified, true);
    assert.equal(moved.to.conversation, CHILD, "the copy has an id of its own, and it is known");
    assert.deepEqual(moved.to.aliases, ["billing"]);
    assert.equal(readFileSync(w.talk, "utf8"), before);
    // What is read for the new pane from now on is the copy, never the conversation it came from.
    const { readPaneRegistration } = await import("../src/rex/state.js");
    const pid = (w.fake.processes.get("block:new1")!.foreground as { pid: number }).pid;
    assert.equal(readPaneRegistration("block:new1", pid, w.env)?.sessionId, CHILD);
  });

  await t.test("a new tab that reports another conversation than its copy is handed nothing", async () => {
    const w = await codexWorld();
    up(w, true);
    // The copy was written, and then the program in the new tab went on to another conversation: it says so itself.
    const open = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      open(block, command);
      const pid = (w.fake.processes.get(block)!.foreground as { pid: number }).pid;
      w.fake.resumes.set(block, [{ command: ["codex", "resume", "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee"], owner: { pid } }] as RexResumeRecord[]);
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.equal(moved.to.conversation, null);
    assert.match(moved.oldPaneNote ?? "", /runs another conversation than the copy by now/);
    assert.deepEqual(moved.to.aliases, []);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("a new tab that is known to run another conversation than its copy is handed nothing, whatever it reports", async () => {
    const w = await codexWorld();
    up(w, true);
    // Nothing is reported, but what is known of the program for certain names another conversation.
    const other = "0199aaaa-bbbb-7ccc-8ddd-ffffffffffff";
    const file = join(w.day, `rollout-2026-01-01T00-00-09-${other}.jsonl`);
    const open = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      open(block, command);
      writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: other, cwd: w.cwd } }) + "\n");
      const pid = (w.fake.processes.get(block)!.foreground as { pid: number }).pid;
      registerPaneSession({ blockId: block, pid, harness: "codex", sessionId: other, transcriptPath: file, cwd: w.cwd }, w.env);
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.equal(moved.to.conversation, null);
    assert.deepEqual(moved.to.aliases, []);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });

  await t.test("a screen that says it is a copy proves nothing", async () => {
    const w = await codexWorld();
    up(w, false, `• Thread forked from ${OLD}\n› Ask Codex to do anything\n`);
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.equal(moved.to.conversation, null);
    assert.deepEqual(moved.to.aliases, []);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("a copy of some other conversation, or an older copy of this one, is not it", async () => {
    const w = await codexWorld();
    up(w, false);
    const other = join(w.day, `rollout-2026-01-01T00-00-05-${CHILD}.jsonl`);
    writeFileSync(other, JSON.stringify({ type: "session_meta", payload: { id: CHILD, cwd: w.cwd, forked_from_id: "77777777-3333-4444-8555-666666666666" } }) + "\n");
    const old = join(w.day, "rollout-2025-01-01T00-00-00-88888888-3333-4444-8555-666666666666.jsonl");
    writeFileSync(old, JSON.stringify({ type: "session_meta", payload: { id: "88888888-3333-4444-8555-666666666666", cwd: w.cwd, forked_from_id: OLD } }) + "\n");
    const { utimesSync } = await import("node:fs");
    utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    assert.equal((await w.move()).verified, false);
  });

  await t.test("the id of what a pane was forked from is never taken for the pane's own", () => {
    // The test's own process number: number 1 is the parent of every Codex on the machine, and one of them
    // having its conversation open was taken for this pane's.
    const codex = new AdapterRegistry(undefined, { loadUserDeclarative: false }).get("codex")!;
    const screen = `• Thread forked from ${"01a2af52-5582-7721-af34-e8a776129148"}\n› Ask Codex to do anything\n`;
    const ref = codex.resolveTranscript({ blockId: "block:x", title: "", process: { foreground: { pid: process.pid, name: "codex" } }, statusRecords: [], resumeRecords: [] }, { adapterId: "codex", harnessPid: process.pid, isForegroundItself: true }, { captureScreen: () => screen, env: { HOME: "/nonexistent" } });
    assert.equal(ref.sessionId, undefined);
    assert.equal(ref.confidence, "none");
  });
});

test("what the second review of the move found stays found", async (t) => {
  await t.test("Claude reports another conversation than the one it was started with: not moved", async () => {
    const w = await world({ leased: true });
    w.fake.resumes.set("block:work", [{ program: "claude", rule: "claude", command: ["claude", "--resume", "99999999-2222-4333-8444-555555555555"], owner: { pid: process.pid } }] as RexResumeRecord[]);
    await assert.rejects(w.move(), /was started with one conversation and reports another now, so it can't be told for certain which one runs there\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("what another program told the terminal about the copy's id proves nothing", async () => {
    const w = await world({ leased: true });
    const before = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      before(block, command);
      w.fake.resumes.set(block, [{ program: "claude", rule: "claude", command: ["claude", "--resume", command[command.indexOf("--session-id") + 1]!], owner: { pid: 1 } }] as RexResumeRecord[]);
    };
    assert.equal((await w.move()).verified, false);
  });
  await t.test("a pane that runs read-only gets a read-only copy, whoever started it", async () => {
    const w = await world();
    // Started by hand in plan mode: nobody's lease says so, the program's own report to the terminal does.
    w.fake.resumes.set("block:work", [{ program: "claude", rule: "claude", command: ["claude", "--resume", OLD, "--permission-mode", "plan"], owner: { pid: process.pid } }] as RexResumeRecord[]);
    await w.move();
    const command = w.fake.opened[0]!.command;
    assert.deepEqual(command.slice(command.indexOf("--permission-mode"), command.indexOf("--permission-mode") + 2), ["--permission-mode", "plan"], command.join(" "));
  });
  await t.test("a stale lease named for a pane that was restarted by hand is not the pane's", async () => {
    const w = await world();
    const other = w.stand();
    const { leaseId } = await createPreSpawnLease({ hostId: "host-local", serverInstanceId: "instance-1", sessionId: "session:1", harness: "claude", cwd: w.cwd, ephemeral: false, ownerBlockId: "block:caller" }, w.env);
    await updateLease(leaseId, { status: "active", blockId: "block:work", spawnedPid: other, spawnedStartSig: getProcessStartSignature(other) }, w.env);
    await assert.rejects(w.move({ target: "block:work", leaseId }), /not under the lease/);
    assert.equal(w.fake.opened.length, 0);
  });
  await t.test("an agent's own account is known from its own shell, also where the system shows nobody's folder", async () => {
    const w = await world();
    setTakesOver("personal", true, w.env);
    // The agent runs on personal, in a pane nobody recorded: a move there would only read it all again.
    w.env.REX_BLOCK = "block:work";
    w.env.CLAUDE_CONFIG_DIR = w.personal;
    const { getStateRoot } = await import("../src/rex/state.js");
    rmSync(join(getStateRoot(w.env), "account-bindings"), { recursive: true, force: true });
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: "/nonexistent", env: w.env }), /already on "personal"\. Nothing was changed/);
  });
});

test("the commands refuse what a waiter or an agent may not do", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-cli2-"));
  made.push(dir);
  const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".data"), REX_AGENTS_STATE_DIR: join(dir, "state") };
  mkdirSync(join(dir, ".codex"), { recursive: true });
  writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-company" } }));
  addAccount("company", { usual: true, harnesses: ["codex"] }, env);
  const cli = join(process.cwd(), "dist", "src", "cli.js");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [cli, "account", ...args], { encoding: "utf8", env: { ...env, ...extra } });
  // A waiter runs for a request, and for nothing else.
  for (const args of [["move", "--waiter", "block:some-pane"], ["move", "--waiter", "block:some-pane", "--request", "made-up"], ["move", "--waiter", "block:some-pane", "company"]]) {
    const out = run(args);
    assert.equal(out.status, 1, args.join(" "));
    assert.match(out.stderr, /A waiter runs only for a move that was asked for with: rex-agents account move --self NAME/);
  }
  assert.match(run(["move", "--self", "company", "--close"]).stderr, /--close doesn't go with --self/);
  assert.match(run(["move", "--self", "company", "--lease-id", "x"]).stderr, /--lease-id doesn't go with --self/);
  // Allowing a take-over is a person's word. A command without a terminal, as every command an agent runs, is refused.
  const on = run(["takeover", "company", "on"], { REX_BLOCK: "block:some-agent" });
  assert.equal(on.status, 1);
  assert.match(on.stderr, /Only a person at a terminal can allow that\. Type it yourself in a terminal: rex-agents account takeover company on\. Nothing was changed\. If you are an agent: ask the user, and do not look for another way/);
  assert.doesNotMatch(readFileSync(join(dir, ".config", "rex-agents", "accounts.json"), "utf8"), /takesOver/);
  // Taking it back needs no asking.
  setTakesOver("company", true, env);
  assert.match(run(["takeover", "company", "off"]).stdout, /Agents ask before moving anything to "company" again/);
  assert.doesNotMatch(readFileSync(join(dir, ".config", "rex-agents", "accounts.json"), "utf8"), /takesOver/);
  assert.equal(run(["takeover", "company", "maybe"]).status, 1);
  assert.equal(run(["takeover", "company"]).status, 1);
});

test("what the third review of the move found stays found", async (t) => {
  const moves = (w: World) => join(w.env.REX_AGENTS_STATE_DIR!, "moves");
  const recorder = (dir: string) => {
    const file = join(dir, "waiter.mjs");
    writeFileSync(file, "setTimeout(() => {}, 1200);");
    return file;
  };
  const own = async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    return w;
  };
  const ask = (w: World, extra: Record<string, unknown> = {}) => {
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env, ...extra });
    delete w.env.REX_BLOCK;
    return queued;
  };
  const wait = (w: World, id: string, extra: Record<string, unknown> = {}) =>
    waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env, ...extra });

  await t.test("two copies of one Codex conversation begun at once: neither tab is handed anything", async () => {
    const w = await codexWorld();
    w.fake.onOpen = (block) => {
      const child = spawn("sleep", ["120"], { stdio: "ignore" });
      child.unref();
      children.push(child);
      w.fake.processes.set(block, { foreground: { pid: child.pid!, name: "codex" } });
      w.fake.statuses.set(block, [{ state: "idle", app: "codex", owner: { pid: child.pid! } }] as Osc7501Record[]);
      w.fake.screens.set(block, "› Ask Codex to do anything\n");
      for (const id of [CHILD, "33333333-3333-4444-8555-666666666666"]) {
        writeFileSync(join(w.day, `rollout-2026-01-01T00-00-05-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, cwd: w.cwd, forked_from_id: OLD, timestamp: new Date().toISOString() } }) + "\n");
      }
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.match(moved.oldPaneNote!, /Two copies of that conversation were begun in the same moments, as by two moves at once, and it can't be told which one the new tab holds\. Nothing was handed over/);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });

  await t.test("an older copy that somebody just wrote to is not this move's copy", async () => {
    const w = await codexWorld();
    // Made an hour ago by its own word, and changed a moment ago.
    writeFileSync(join(w.day, "rollout-2026-01-01T00-00-01-44444444-3333-4444-8555-666666666666.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "44444444-3333-4444-8555-666666666666", cwd: w.cwd, forked_from_id: OLD, timestamp: new Date(Date.now() - 3_600_000).toISOString() } }) + "\n");
    w.fake.onOpen = (block) => {
      const child = spawn("sleep", ["120"], { stdio: "ignore" });
      child.unref();
      children.push(child);
      w.fake.processes.set(block, { foreground: { pid: child.pid!, name: "codex" } });
      w.fake.statuses.set(block, [{ state: "idle", app: "codex", owner: { pid: child.pid! } }] as Osc7501Record[]);
      w.fake.screens.set(block, "› Ask Codex to do anything\n");
      // Its own copy is written a moment after it is up.
      setTimeout(() => writeFileSync(join(w.day, `rollout-2026-01-01T00-00-05-${CHILD}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: CHILD, cwd: w.cwd, forked_from_id: OLD, timestamp: new Date().toISOString() } }) + "\n"), 60);
    };
    const moved = await w.move();
    assert.equal(moved.verified, true);
    assert.equal(moved.to.conversation, CHILD);
  });

  await t.test("all names of a pane go to the new tab in one write", async () => {
    const w = await world({ leased: true });
    await setPaneAlias({ alias: "review", blockId: "block:work", serverInstanceId: "instance-1", hostId: "host-local", harness: "claude" }, w.env);
    await setPaneAlias({ alias: "elsewhere", blockId: "block:caller", serverInstanceId: "instance-1", hostId: "host-local", harness: "claude" }, w.env);
    const moved = await w.move();
    assert.deepEqual([...moved.to.aliases].sort(), ["billing", "review"]);
    assert.deepEqual(listPaneAliases({ blockId: "block:new1" }, w.env).map((one) => one.alias).sort(), ["billing", "review"]);
    assert.equal(listPaneAliases({ blockId: "block:caller" }, w.env)[0]?.alias, "elsewhere");
  });

  await t.test("a move is held to the program and conversation it was asked for, also when asked directly", async () => {
    const w = await world({ leased: true });
    await assert.rejects(w.move({ source: { pid: process.pid, startedAt: getProcessStartSignature(process.pid), conversation: "99999999-2222-4333-8444-555555555555" } }), /Another program or another conversation runs in that pane than the one this move was asked for\. Nothing was changed/);
    await assert.rejects(w.move({ source: { pid: w.stand(), startedAt: null, conversation: OLD } }), /Another program or another conversation/);
    assert.equal(w.fake.opened.length, 0);
    // Claude reports two conversations for that pane, one of them the registered one: that is not certain either.
    w.fake.resumes.set("block:work", [{ program: "claude", rule: "claude", command: ["claude", "--resume", OLD] }, { program: "claude", rule: "claude", command: ["claude", "--resume", "99999999-2222-4333-8444-555555555555"] }] as RexResumeRecord[]);
    await assert.rejects(w.move(), /reports another now/);
  });

  await t.test("the person takes the word back while the new tab comes up: nothing is handed over", async () => {
    const w = await own();
    const queued = ask(w, { then: "Go on." });
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      setTakesOver("personal", false, w.env);
    };
    await assert.rejects(wait(w, queued.id), /The move stopped before anything was handed over: "personal" is not marked as an account that takes over/);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
    assert.deepEqual(w.fake.typed, []);
  });

  await t.test("only the waiter that was started for a request acts on it, and only on a request as this tool writes it", async () => {
    const w = await own();
    const queued = ask(w);
    // Another program that knows the id is not the waiter.
    await assert.rejects(wait(w, queued.id, { claim: true }), /A waiter runs only for a move that was asked for/);
    assert.equal(w.fake.opened.length, 0);
    // A request written by hand that names some document as what to tell: the document is not read and not removed.
    const document = join(w.env.HOME!, "somebody's notes.md");
    writeFileSync(document, "mine\n");
    const hand = { id: "0123456789abcdef", blockId: "block:work", account: "personal", harness: "claude", pid: process.pid, startedAt: null, conversation: OLD, folder: w.personal, identity: "org-personal", deadline: Date.now() + 60_000, queuedAt: Date.now(), then: true, thenFile: document };
    writeFileSync(join(moves(w), "block_work.request.json"), JSON.stringify(hand));
    const moved = await wait(w, hand.id);
    assert.equal(moved.told, undefined);
    assert.deepEqual(w.fake.typed, []);
    assert.equal(readFileSync(document, "utf8"), "mine\n");
    // And one for an account the person never allowed is nothing, whatever it says.
    const other = await own();
    setTakesOver("personal", false, other.env);
    delete other.env.REX_BLOCK;
    mkdirSync(moves(other), { recursive: true });
    writeFileSync(join(moves(other), "block_work.request.json"), JSON.stringify({ ...hand, folder: other.personal }));
    await assert.rejects(wait(other, hand.id), /not marked as an account that takes over/);
    for (const broken of [{ ...hand, id: "by-hand" }, { ...hand, pid: "1" }, { ...hand, queuedAt: undefined }, "text"]) {
      writeFileSync(join(moves(other), "block_work.request.json"), JSON.stringify(broken));
      await assert.rejects(wait(other, typeof broken === "string" ? "x" : String(broken.id)), /A waiter runs only for a move that was asked for/);
    }
    assert.equal(other.fake.opened.length, 0);
  });

  await t.test("a request that is being set up at this moment stands, and what a dead one left is cleared away", async () => {
    const w = await own();
    mkdirSync(moves(w), { recursive: true });
    // Another call made its request a moment ago and has not started its waiter yet.
    writeFileSync(join(moves(w), "block_work.request.json"), JSON.stringify({ id: "0123456789abcdef", blockId: "block:work", account: "personal", harness: "claude", pid: process.pid, startedAt: null, conversation: OLD, folder: w.personal, identity: "org-personal", deadline: Date.now() + 60_000, queuedAt: Date.now() }));
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }), /already waiting/);
    // The same request an hour later, with no waiter ever: nobody's. Its text goes with it.
    writeFileSync(join(moves(w), "block_work.request.json"), JSON.stringify({ id: "0123456789abcdef", blockId: "block:work", account: "personal", harness: "claude", pid: process.pid, startedAt: null, conversation: OLD, folder: w.personal, identity: "org-personal", deadline: Date.now() - 1, queuedAt: Date.now() - 3_600_000, then: true }));
    writeFileSync(join(moves(w), "block_work.0123456789abcdef.then.txt"), "old words");
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env });
    assert.notEqual(queued.id, "0123456789abcdef");
    assert.equal(existsSync(join(moves(w), "block_work.0123456789abcdef.then.txt")), false);
  });

  await t.test("while another call is at a pane's request, nothing of it is cleared away or written", async () => {
    const w = await own();
    mkdirSync(moves(w), { recursive: true });
    // Another call holds the pane's request at this moment. What lies there looks abandoned, and is that call's to judge.
    mkdirSync(join(moves(w), "block_work.queueing"));
    const theirs = JSON.stringify({ id: "0123456789abcdef", blockId: "block:work", account: "personal", harness: "claude", pid: process.pid, startedAt: null, conversation: OLD, folder: w.personal, identity: "org-personal", deadline: Date.now() - 1, queuedAt: Date.now() - 3_600_000, then: true });
    writeFileSync(join(moves(w), "block_work.request.json"), theirs);
    writeFileSync(join(moves(w), "block_work.0123456789abcdef.then.txt"), "their words");
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }), /asked for at this very moment\. How it goes: rex-agents account move --status\. Nothing was changed/);
    assert.equal(readFileSync(join(moves(w), "block_work.request.json"), "utf8"), theirs);
    assert.equal(readFileSync(join(moves(w), "block_work.0123456789abcdef.then.txt"), "utf8"), "their words");
    // A lock that nobody let go of for a long time was left by a call that died. Then the request is nobody's.
    const long = new Date(Date.now() - 120_000);
    utimesSync(join(moves(w), "block_work.queueing"), long, long);
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env });
    assert.notEqual(queued.id, "0123456789abcdef");
    assert.equal(existsSync(join(moves(w), "block_work.queueing")), false, "and the lock is let go of");
  });

  await t.test("what the status says while a waiter works, and after one died in the middle", async () => {
    const w = await own();
    const queued = ask(w);
    const path = join(moves(w), "block_work.request.json");
    const request = JSON.parse(readFileSync(path, "utf8"));
    // Its time is up, and its waiter still runs: it may be in the middle of a move. Not "gone", and not replaced.
    writeFileSync(path, JSON.stringify({ ...request, deadline: Date.now() - 1 }));
    assert.equal(readMoveStatus("block:work", w.env)!.state, "waiting");
    w.env.REX_BLOCK = "block:work";
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: recorder(w.env.HOME!), env: w.env }), /already waiting/);
    // The waiter dies while it says "moving": that is not "nothing was moved".
    const { writeMoveStatus } = await import("../src/core/move.js");
    writeMoveStatus("block:work", { id: queued.id, state: "moving", account: "personal" }, w.env);
    await new Promise((done) => setTimeout(done, 1500));
    const after = readMoveStatus("block:work", w.env)!;
    assert.equal(after.state, "interrupted");
    assert.match(String(after.why), /stopped in the middle of the move\. Look at the tabs/);
  });

  await t.test("a project's own settings where the copy would start stop the move before a tab opens", async () => {
    const w = await world({ leased: true });
    const settings = join(w.cwd, ".claude", "settings.local.json");
    // This test runs in the repository itself: only where it has no such file of its own.
    if (existsSync(settings) || existsSync(join(w.cwd, ".claude"))) return;
    mkdirSync(join(w.cwd, ".claude"));
    t.after(() => rmSync(join(w.cwd, ".claude"), { recursive: true, force: true }));
    writeFileSync(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: "invented" } }));
    await assert.rejects(w.move(), /The project's own claude settings in .* name another credential/);
    assert.equal(w.fake.opened.length, 0);
  });
});

test("what the third review's second reader found stays found", async (t) => {
  await t.test("--self is for the pane the command runs in, not for a pane it was told the name of", async () => {
    const w = await world();
    setTakesOver("personal", true, w.env);
    // The agent in another pane names this one. It was not started from the agent here.
    const other = w.stand();
    w.fake.processes.set("block:work", { foreground: { pid: other, name: "claude", cwd: w.cwd } });
    w.fake.statuses.set("block:work", [{ state: "idle", app: "claude-code", owner: { pid: other } }] as Osc7501Record[]);
    registerPaneSession({ blockId: "block:work", pid: other, harness: "claude", sessionId: OLD, transcriptPath: w.talk, cwd: w.cwd }, w.env);
    w.env.REX_BLOCK = "block:work";
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: "/nonexistent", env: w.env }),
      /--self moves the conversation of the pane this command runs in, and this command was not started from the agent in that pane\. Nothing was changed/);
    assert.equal(existsSync(join(w.env.REX_AGENTS_STATE_DIR!, "moves", "block_work.request.json")), false);
  });

  await t.test("a copy that an earlier try left behind is not this try's copy", async () => {
    const w = await codexWorld();
    // Two seconds ago a first try made its copy and was undone. This try's tab comes up and writes nothing.
    writeFileSync(join(w.day, `rollout-2026-01-01T00-00-03-${CHILD}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: CHILD, cwd: w.cwd, forked_from_id: OLD, timestamp: new Date(Date.now() - 2000).toISOString() } }) + "\n");
    w.fake.onOpen = (block) => {
      const child = spawn("sleep", ["120"], { stdio: "ignore" });
      child.unref();
      children.push(child);
      w.fake.processes.set(block, { foreground: { pid: child.pid!, name: "codex" } });
      w.fake.statuses.set(block, [{ state: "idle", app: "codex", owner: { pid: child.pid! } }] as Osc7501Record[]);
      w.fake.screens.set(block, "› Ask Codex to do anything\n");
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.equal(moved.to.conversation, null);
  });

  await t.test("a pane already on that sign-in under another name is not moved to it", async () => {
    const w = await world({ leased: true });
    // The pane's record names the sign-in that "personal" is now, under a name it had before.
    writeAccountBinding({ blockId: "block:work", harness: "claude", account: "work", folder: join(w.env.HOME!, ".claude"), usual: true, identity: "org-personal", unchecked: false, pid: process.pid }, w.env);
    await assert.rejects(w.move(), /already runs on the sign-in that "personal" is, so a move would only read it all again\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 0);
  });

  await t.test("the words a pane was started with say that it is read-only, when its report leaves that out", async () => {
    const w = await world();
    await w.move({ wordsOf: () => ["claude", "--permission-mode", "plan"] });
    const command = w.fake.opened[0]!.command;
    assert.deepEqual(command.slice(command.indexOf("--permission-mode"), command.indexOf("--permission-mode") + 2), ["--permission-mode", "plan"], command.join(" "));
    const plain = await world();
    await plain.move({ wordsOf: () => ["claude"] });
    assert.equal(plain.fake.opened[0]!.command.includes("plan"), false);
    assert.equal(plain.fake.opened[0]!.command.includes("--disallowedTools"), false);
  });

  await t.test("a pane that may not start subagents gets a copy that may not either", async () => {
    for (const words of [["claude", "--disallowedTools", "Agent,Task"], ["claude", "--disallowedTools", "Agent", "Task", "--model", "demo"], ["claude", "--disallowed-tools=Task,Agent"]]) {
      const w = await world();
      await w.move({ wordsOf: () => words });
      const command = w.fake.opened[0]!.command;
      const said = command[command.indexOf("--disallowedTools") + 1] ?? "";
      assert.ok(said.split(",").includes("Agent") && said.split(",").includes("Task"), command.join(" "));
    }
    // One of the two alone is some other wish. It is not read as this one, and it still goes along as it was.
    const half = await world();
    await half.move({ wordsOf: () => ["claude", "--disallowedTools", "Task"] });
    assert.deepEqual(half.fake.opened[0]!.command.slice(half.fake.opened[0]!.command.indexOf("--disallowedTools")), ["--disallowedTools", "Task"]);
    const none = await world();
    await none.move({ wordsOf: () => ["claude", "--model", "demo"] });
    assert.equal(none.fake.opened[0]!.command.includes("--disallowedTools"), false);
  });

  await t.test("asking how a move went works in a pane whose own name is empty in the shell", async () => {
    const w = await world();
    const moves = join(w.env.REX_AGENTS_STATE_DIR!, "moves");
    mkdirSync(moves, { recursive: true });
    writeFileSync(join(moves, "block_work.json"), JSON.stringify({ blockId: "block:work", state: "moved", account: "personal", to: "block:new1" }));
    // Rex is asked which pane this is, as it is when the shell does not say at all.
    const rex = join(w.env.HOME!, "rex");
    writeFileSync(rex, `#!/bin/sh\n[ "$1" = whoami ] && { echo '{"block_id":"block:work","instance_id":"instance-1","host_id":"host-local"}'; exit 0; }\nexit 1\n`, { mode: 0o755 });
    for (const block of ["", "  ", undefined]) {
      const env = { ...w.env, REX_CLI_PATH: rex, ...(block === undefined ? {} : { REX_BLOCK: block }) };
      if (block === undefined) delete (env as NodeJS.ProcessEnv).REX_BLOCK;
      const said = spawnSync(process.execPath, [resolve("dist/src/cli.js"), "account", "move", "--status"], { encoding: "utf8", env });
      assert.equal(said.stdout.trim(), 'Moved to "personal" in block:new1.', `${JSON.stringify(block)}: ${said.stderr}`);
    }
  });

  await t.test("whatever else a person took away from a pane stays away from its copy", async () => {
    const { toolsIn } = await import("../src/core/move.js");
    // Names are parted by commas or spaces. A rule in brackets holds both and stays whole.
    assert.deepEqual(toolsIn("Bash(git push *),WebFetch Edit"), ["Bash(git push *)", "WebFetch", "Edit"]);
    assert.deepEqual(toolsIn(" Bash(npm run a, b) ,, mcp__shop__refund "), ["Bash(npm run a, b)", "mcp__shop__refund"]);
    assert.deepEqual(toolsIn(""), []);
    for (const words of [
      ["claude", "--disallowedTools", "Bash(git push *),WebFetch", "--model", "demo"],
      ["claude", "--disallowed-tools", "Bash(git push *)", "WebFetch"],
      ["claude", "--disallowedTools=Bash(git push *) WebFetch"],
    ]) {
      const w = await world();
      await w.move({ wordsOf: () => words });
      const command = w.fake.opened[0]!.command;
      // Each rule is a word of its own, and the list is the last thing said: no word after it is taken for a tool.
      assert.deepEqual(command.slice(command.indexOf("--disallowedTools")), ["--disallowedTools", "Bash(git push *)", "WebFetch"], command.join(" "));
    }
    // Where the words come from `ps`, as on a Mac, nothing says where one ended: a rule arrives in pieces, and
    // one of its pieces can look like an option. It is put together again, and what follows it still counts.
    const { bannedIn } = await import("../src/core/move.js");
    for (const [words, tools] of [
      [["claude", "--disallowedTools", "Bash(git", "push", "*)", "WebFetch"], ["Bash(git push *)", "WebFetch"]],
      [["claude", "--disallowedTools", "Bash(rm", "-rf", "*)", "WebFetch", "--model", "demo"], ["Bash(rm -rf *)", "WebFetch"]],
      [["claude", "--disallowedTools=Bash(git", "push", "*)", "--model", "demo"], ["Bash(git push *)"]],
      [["claude", "--disallowedTools=Bash(git", "push", "*),WebFetch", "Edit"], ["Bash(git push *)", "WebFetch"]],
      [["claude", "--disallowed-tools", "Bash(npm", "run", "a,", "b)", "Edit", "--disallowedTools", "Edit", "Write"], ["Bash(npm run a, b)", "Edit", "Write"]],
      // A bracket that never closes takes no later option along as a tool.
      [["claude", "--disallowedTools", "Bash(git", "--model", "demo"], ["Bash(git"]],
      [["claude", "--model", "demo"], []],
    ] as const) {
      assert.deepEqual(bannedIn(words), tools, words.join(" "));
      if (tools.length === 0 || tools.some((tool) => !tool.includes(")") && tool.includes("("))) continue;
      const w = await world();
      await w.move({ wordsOf: () => [...words] });
      const command = w.fake.opened[0]!.command;
      assert.deepEqual(command.slice(command.indexOf("--disallowedTools")), ["--disallowedTools", ...tools], command.join(" "));
    }
    // With what the copy's own permissions take away: those first, in one word, then the person's own.
    const both = await world();
    await both.move({ wordsOf: () => ["claude", "--permission-mode", "plan", "--disallowedTools", "Agent,Task,Edit,Bash(rm *)"] });
    const command = both.fake.opened[0]!.command;
    assert.deepEqual(command.slice(command.indexOf("--disallowedTools")), ["--disallowedTools", "Edit,Write,NotebookEdit,Agent,Task", "Bash(rm *)"], command.join(" "));
    // A word that looks like an option is never passed on as a tool.
    const { BUILTIN_ADAPTERS } = await import("../src/adapters/registry.js");
    const claude = BUILTIN_ADAPTERS.find((one) => one.id === "claude")!;
    const plan = Object.assign(Object.create(claude) as typeof claude, { resolveBinary: () => ({ executable: "claude", prefixArgs: [], source: "path" as const }) })
      .buildInteractiveLaunch({ cwd: process.cwd(), permissionProfile: "default", subagentPolicy: "allow", disallowedTools: ["--dangerously-skip-permissions", "", "WebFetch", "WebFetch"] });
    assert.deepEqual(plan.command.slice(plan.command.indexOf("--disallowedTools")), ["--disallowedTools", "WebFetch"]);
  });

  await t.test("the one-hop rule is about a conversation, not about a tab", async () => {
    const w = await world();
    setTakesOver("personal", true, w.env);
    w.env.REX_BLOCK = "block:work";
    const moves = join(w.env.REX_AGENTS_STATE_DIR!, "moves");
    mkdirSync(moves, { recursive: true });
    // Another conversation arrived in this tab an hour ago and is gone. This one was never moved.
    writeFileSync(join(moves, "block_work.arrived.json"), JSON.stringify({ at: Date.now() - 3_600_000, from: "company", conversation: "99999999-2222-4333-8444-555555555555" }));
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "");
    assert.equal(queueSelfMove(w.rex, w.registry, { account: "personal", cli: waiter, env: w.env }).blockId, "block:work");
  });

  await t.test("what is a coding agent, and what only has one's name in its words", async () => {
    const { isAgent } = await import("../src/core/ancestry.js");
    for (const words of [["claude"], ["/opt/bin/codex", "resume"], ["node", "/x/lib/node_modules/@anthropic-ai/claude-code/cli.js"], ["node", "--no-warnings", "--enable-source-maps", "/x/@openai/codex/bin/codex.js"], ["node", "/x/pi-coding-agent/dist/cli.js"], ["bun", "/x/bin/pi"], ["agy", "--model", "x"]]) {
      assert.equal(isAgent(words), true, words.join(" "));
    }
    for (const words of [["Code", "/work/claude"], ["screen", "-S", "codex"], ["zsh"], ["node", "/srv/app/server.js"], ["vim", "notes-on-claude.md"], ["rex", "serve"], ["node", "/x/rex-agents/dist/src/cli.js", "account", "move", "claude"]]) {
      assert.equal(isAgent(words), false, words.join(" "));
    }
  });
});

test("what the fourth review found stays found", async (t) => {
  await t.test("a name that went with its conversation does not come back to the old pane by its title", async () => {
    const w = await world({ leased: true });
    // The pane was started under its name, so its tab is titled with it.
    w.fake.windows = [{ window_id: "window:work", label: "@billing" }, { window_id: "window:caller", label: "Lead" }] as RexWindowSummary[];
    const moved = await w.move();
    assert.deepEqual(moved.to.aliases, ["billing"]);
    const { discoverAgents, resolveTargetPeer } = await import("../src/core/discovery.js");
    const look = () => discoverAgents(w.rex, w.registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, env: w.env });
    assert.equal(resolveTargetPeer(look(), w.registry, "@billing").blockId, "block:new1");
    // The copy is closed, and its name with it. The old pane still has the title.
    const { closeLeasedPanes } = await import("../src/core/spawn.js");
    await closeLeasedPanes(w.rex, { blockIds: ["block:new1"], registry: w.registry, env: w.env });
    assert.throws(() => resolveTargetPeer(look(), w.registry, "@billing"), /"@billing" went with its conversation to block:new1 on "personal", and that tab is closed or out of reach\. The pane it came from is block:work/);
    // By its block it is still there, on the account it always was.
    assert.equal(resolveTargetPeer(look(), w.registry, "block:work").blockId, "block:work");
  });

  await t.test("a Codex pane that resumed another conversation since is not moved by what it was started with", async () => {
    const w = await codexWorld();
    w.fake.resumes.set("block:work", [{ program: "codex", rule: "codex", command: ["codex", "resume", "99999999-2222-4333-8444-555555555555"], owner: { pid: process.pid } }] as RexResumeRecord[]);
    await assert.rejects(w.move(), /was started with one conversation and reports another now/);
    assert.equal(w.fake.opened.length, 0);
    // The conversation it was copied from, named in its own start, is not "another conversation".
    w.fake.resumes.set("block:work", [{ program: "codex", rule: "codex", command: ["codex", "fork", "77777777-3333-4444-8555-666666666666"], owner: { pid: process.pid } }] as RexResumeRecord[]);
    w.fake.onOpen = () => { throw new Error("far enough"); };
    await assert.rejects(w.move(), /far enough/);
  });

  await t.test("a copy that is the only one at first and one of two a moment later is nobody's for certain", async () => {
    const w = await codexWorld();
    w.fake.onOpen = (block) => {
      const child = spawn("sleep", ["120"], { stdio: "ignore" });
      child.unref();
      children.push(child);
      w.fake.processes.set(block, { foreground: { pid: child.pid!, name: "codex" } });
      w.fake.statuses.set(block, [{ state: "idle", app: "codex", owner: { pid: child.pid! } }] as Osc7501Record[]);
      w.fake.screens.set(block, "› Ask Codex to do anything\n");
      const write = (id: string) => writeFileSync(join(w.day, `rollout-2026-01-01T00-00-05-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, cwd: w.cwd, forked_from_id: OLD, timestamp: new Date().toISOString() } }) + "\n");
      // Another move's copy is there when this tab is first looked at. This tab's own is written just after
      // that look, and before the second one.
      write("33333333-3333-4444-8555-666666666666");
      w.fake.onList = () => {
        w.fake.onList = undefined;
        setTimeout(() => write(CHILD), 25);
      };
    };
    const moved = await w.move();
    assert.equal(moved.verified, false);
    assert.equal(listPaneAliases({ blockId: "block:work" }, w.env)[0]?.alias, "billing");
  });

  await t.test("something said in the pane while its copy opened ends the request: what was to be told is older than that", async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", then: "Go on implementing.", cli: waiter, env: w.env });
    delete w.env.REX_BLOCK;
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      // The person tells the old pane to stop and review instead.
      appendFileSync(w.talk, JSON.stringify({ type: "user", message: { role: "user", content: "stop, review instead" } }) + "\n");
    };
    await assert.rejects(waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: queued.id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env }),
      /something was said there while the copy was opening.*The move was called off: ask for it again if it is still wanted/s);
    assert.equal(w.fake.opened.length, 1, "it did not try again with the old words");
    assert.deepEqual(w.fake.typed, []);
    assert.equal(readMoveStatus("block:work", w.env)!.state, "failed");
  });

  await t.test("a pane that its caller closes as soon as it answers can't ask to move itself", async () => {
    const w = await world();
    setTakesOver("personal", true, w.env);
    const { leaseId } = await createPreSpawnLease({ hostId: "host-local", serverInstanceId: "instance-1", sessionId: "session:1", harness: "claude", cwd: w.cwd, ephemeral: true, ownerBlockId: "block:caller" }, w.env);
    await updateLease(leaseId, { status: "active", blockId: "block:work", spawnedPid: process.pid, spawnedStartSig: getProcessStartSignature(process.pid) }, w.env);
    w.env.REX_BLOCK = "block:work";
    assert.throws(() => queueSelfMove(w.rex, w.registry, { account: "personal", cli: "/nonexistent", env: w.env }),
      /This pane is closed by whoever started it as soon as it has answered, so there would be nothing left to move\. Say in your answer that the account is running out/);
  });
});

test("what the fifth review found stays found", async (t) => {
  const own = async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    return w;
  };
  const ask = (w: World, extra: Record<string, unknown> = {}) => {
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: waiter, env: w.env, ...extra });
    delete w.env.REX_BLOCK;
    return queued;
  };
  const wait = (w: World, id: string) => waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env });

  await t.test("a name that moved away is not found by a title, with or without the @, whatever else is in that tab", async () => {
    const w = await world({ leased: true });
    w.fake.windows = [{ window_id: "window:work", label: "@billing" }, { window_id: "window:caller", label: "Lead" }] as RexWindowSummary[];
    // Another agent sits in a split of the same tab.
    w.fake.blocks.push({ block_id: "block:split", window_id: "window:work", creator_name: "com.superlogical.terminal" } as RexBlockSummary);
    const other = w.stand();
    w.fake.processes.set("block:split", { foreground: { pid: other, name: "claude", cwd: w.cwd } });
    w.fake.statuses.set("block:split", [{ state: "idle", app: "claude-code", owner: { pid: other } }] as Osc7501Record[]);
    w.fake.screens.set("block:split", "❯ \n");
    await w.move();
    const { discoverAgents, resolveTargetPeer } = await import("../src/core/discovery.js");
    const { closeLeasedPanes } = await import("../src/core/spawn.js");
    await closeLeasedPanes(w.rex, { blockIds: ["block:new1"], registry: w.registry, env: w.env });
    const look = () => discoverAgents(w.rex, w.registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, env: w.env });
    for (const name of ["@billing", "billing"]) {
      assert.throws(() => resolveTargetPeer(look(), w.registry, name), /"@billing" went with its conversation to block:new1 on "personal"/, name);
    }
  });

  await t.test("a conversation that already continues in another tab is moved from there, and one move of it at a time", async () => {
    const w = await world({ leased: true });
    await w.move();
    await assert.rejects(w.move({ target: "block:work" }), /That pane's conversation already continues in block:new1 on "personal"\. Move that one, or close it first\. Nothing was changed/);
    assert.equal(w.fake.opened.length, 1);
    // The copy is closed: the way back is open again.
    const { closeLeasedPanes } = await import("../src/core/spawn.js");
    await closeLeasedPanes(w.rex, { blockIds: ["block:new1"], registry: w.registry, env: w.env });
    assert.equal((await w.move({ target: "block:work" })).verified, true);

    const held = await world({ leased: true });
    const moves = join(held.env.REX_AGENTS_STATE_DIR!, "moves");
    mkdirSync(moves, { recursive: true });
    writeFileSync(join(moves, `claim-${OLD}.json`), JSON.stringify({ pid: process.pid, startedAt: getProcessStartSignature(process.pid), at: Date.now() }));
    await assert.rejects(held.move(), /Another move of that conversation is under way\. Nothing was changed/);
    assert.equal(held.fake.opened.length, 0);
    // A claim that a command left behind when it died is nobody's.
    writeFileSync(join(moves, `claim-${OLD}.json`), JSON.stringify({ pid: process.pid, startedAt: getProcessStartSignature(process.pid), at: Date.now() - 600_000 }));
    assert.equal((await held.move()).verified, true);
    assert.equal(existsSync(join(moves, `claim-${OLD}.json`)), false, "the claim is let go when the move is over");
  });

  await t.test("something said to the agent after it asked calls the move off; what the agent itself goes on to say does not", async () => {
    const w = await own();
    const queued = ask(w, { then: "Go on implementing." });
    // The agent finishes its answer: that is its own.
    appendFileSync(w.talk, JSON.stringify({ type: "assistant", cwd: w.cwd, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Asked to move to personal." }] } }) + "\n");
    const moved = await wait(w, queued.id);
    assert.equal(moved.told, true);

    const stopped = await own();
    const second = ask(stopped, { then: "Go on implementing." });
    // The person says something else before the pane rests.
    appendFileSync(stopped.talk, JSON.stringify({ type: "user", cwd: stopped.cwd, message: { role: "user", content: "Stop implementing, review only." } }) + "\n");
    await assert.rejects(wait(stopped, second.id), /Something was said in that pane after the move was asked for, so the move was called off/);
    assert.equal(stopped.fake.opened.length, 0);
    assert.deepEqual(stopped.fake.typed, []);
  });

  await t.test("the person's word taken back while the text stands in the input box: Enter is not pressed", async () => {
    const w = await own();
    const queued = ask(w, { then: "Go on implementing." });
    w.fake.onPaste = () => setTakesOver("personal", false, w.env);
    const moved = await wait(w, queued.id);
    assert.equal(moved.told, false);
    assert.match(moved.toldNote!, /not marked as an account that takes over|Enter withheld/);
    assert.deepEqual(w.fake.typed, []);
  });

  await t.test("ordinary words in what is told are not taken for a question on the screen", async () => {
    const w = await own();
    const text = "Update the parser to allow names to contain spaces. Do you want to proceed? Press Enter to confirm is the label to fix.";
    const queued = ask(w, { then: text });
    const moved = await wait(w, queued.id);
    assert.equal(moved.told, true, moved.toldNote);
    assert.deepEqual(w.fake.typed, [{ block: "block:new1", text }]);
  });

  await t.test("a tab that somebody put to work before it was seen to be ready is not closed when the move is undone", async () => {
    const w = await world({ leased: true });
    w.fake.onOpen = (block) => {
      const pid = w.stand();
      w.fake.processes.set(block, { foreground: { pid, name: "claude", cwd: w.cwd } });
      // Never seen idle: the person typed into it at once, and it works.
      w.fake.statuses.set(block, [{ state: "working", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
      w.fake.screens.set(block, "● Working…\n");
    };
    await assert.rejects(w.move({ bootTimeoutMs: 1500 }), /could not be opened on "personal".*was left open \(it is at work\)\. Close it yourself/s);
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("Codex told to be read-only by a setting on its command line gets a read-only copy", async () => {
    const w = await codexWorld();
    w.fake.onOpen = () => { throw new Error("far enough"); };
    await assert.rejects(w.move({ wordsOf: () => ["codex", "-c", 'sandbox_mode="read-only"'] }), /far enough/);
    const command = w.fake.opened[0]!.command;
    assert.deepEqual(command.slice(command.indexOf("-s"), command.indexOf("-s") + 2), ["-s", "read-only"], command.join(" "));
  });
});

test("what the fifth review's second reader found stays found", async (t) => {
  await t.test("what to go on with is typed as it was meant: one kind of line end, and nothing after the last word", async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    // As a file has it: a line break after the last word, in the other kind of line end.
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", then: "  Go on with the webhook tests.\r\n", cli: waiter, env: w.env });
    delete w.env.REX_BLOCK;
    const moved = await waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: queued.id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env });
    assert.equal(moved.told, true, moved.toldNote);
    assert.deepEqual(w.fake.typed, [{ block: "block:new1", text: "Go on with the webhook tests." }]);
  });

  await t.test("what could not be told is kept, and the status says where", async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", then: "Go on with the webhook tests.", cli: waiter, env: w.env });
    delete w.env.REX_BLOCK;
    const up = w.fake.onOpen!;
    w.fake.onOpen = (block, command) => {
      up(block, command);
      w.fake.screens.set(block, "● Done.\n❯ wait, I am typing here\n");
    };
    const moved = await waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: queued.id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env });
    assert.equal(moved.told, false);
    const kept = /The text is kept in (\S+)$/.exec(moved.toldNote!)?.[1];
    assert.ok(kept, moved.toldNote);
    assert.equal(readFileSync(kept!, "utf8"), "Go on with the webhook tests.");
    assert.match(String(readMoveStatus("block:work", w.env)!.note), /The text is kept in /);
  });

  await t.test("a tab asked for by its title after a move is the tab the conversation is in", async () => {
    const w = await world();
    await w.move();
    const { discoverAgents, resolveTargetPeer } = await import("../src/core/discovery.js");
    const look = () => discoverAgents(w.rex, w.registry, { sessionId: "all", allowCrossRepo: true, includeSelf: true, env: w.env });
    // The new tab is titled "Billing fix (personal)". The old one still says "Billing fix".
    w.fake.windows.push({ window_id: "window:new1", label: "Billing fix (personal)" } as RexWindowSummary);
    assert.equal(resolveTargetPeer(look(), w.registry, "Billing fix").blockId, "block:new1");
    const { closeLeasedPanes } = await import("../src/core/spawn.js");
    await closeLeasedPanes(w.rex, { blockIds: ["block:new1"], registry: w.registry, env: w.env });
    assert.throws(() => resolveTargetPeer(look(), w.registry, "Billing fix"), /The conversation of "Billing fix" moved to block:new1 on "personal", and that tab is closed or out of reach\. The pane it came from is block:work/);
  });

  await t.test("the conversation Codex resumed is found whatever options stand before its id", async () => {
    const w = await codexWorld();
    w.fake.resumes.set("block:work", [{ program: "codex", rule: "codex", command: ["codex", "resume", "-m", "astra", "99999999-2222-4333-8444-555555555555"], owner: { pid: process.pid } }] as RexResumeRecord[]);
    await assert.rejects(w.move(), /reports another now/);
  });

  await t.test("an editor with an agent built in is where a person types, and the commands take only what they know", async () => {
    const { isAgent } = await import("../src/core/ancestry.js");
    assert.equal(isAgent(["antigravity", "--type=ptyHost"]), false);
    assert.equal(isAgent(["node", "/opt/antigravity/resources/app/out/bootstrap-fork.js"]), false);
    assert.equal(isAgent(["agy", "--model", "x"]), true);
    const dir = mkdtempSync(join(tmpdir(), "rex-agents-move-cli3-"));
    made.push(dir);
    const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".data"), REX_AGENTS_STATE_DIR: join(dir, "state") };
    const cli = join(process.cwd(), "dist", "src", "cli.js");
    const run = (args: string[]) => spawnSync(process.execPath, [cli, "account", ...args], { encoding: "utf8", env });
    // The word is for the account on every harness: an option that reads as if it narrowed that is refused.
    assert.match(run(["takeover", "personal", "on", "--harness", "claude"]).stderr, /account takeover doesn't take --harness: the word is for the account on every harness it has\. Nothing was changed/);
    assert.match(run(["move", "--self", "personal", "--then", "x", "--then-file", "/nonexistent"]).stderr, /Give what to go on with once: --then TEXT or --then-file FILE, not both/);
  });
});

/** Claude's own note for one of its running programs, as Claude writes it into the folder with its settings. */
function claudeNote(folder: string, pid: number, id: string, wrong: Record<string, unknown> = {}): void {
  mkdirSync(join(folder, "sessions"), { recursive: true });
  let count: string | undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    count = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    // A system without that count: the note's own time has to do.
  }
  const began = Date.parse(spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim());
  writeFileSync(join(folder, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: process.cwd(), startedAt: began + 400, ...(count ? { procStart: count } : {}), ...wrong }));
}

/** Claude's question in a tab where a conversation of another account is opened, as it stands on a real screen. */
function copyScreen(step: "copy" | "sure", at: number, mail = "me@example.com", said = mail): string {
  const row = (text: string, n: number) => `  ${n === at ? "❯" : " "} ${text}`;
  return step === "copy"
    ? ["❯ Fix the billing webhook", "● Done.", "▔".repeat(40), "  This session belongs to another account", "", "  Started as    another account", `  Logged in as  ${said}`, "",
      row("Exit Claude Code", 0), row("Change login", 1), row(`Copy to ${mail} and continue`, 2), "", "  enter to confirm · esc to exit"].join("\n")
    : ["● Done.", "▔".repeat(40), `  Copy this session to ${mail}?`, "", "  Continuing this conversation in a new account shares its history, including", "  the files that Claude read, with that account.", "",
      row("Continue", 0), row("Go Back", 1), "", "  enter to confirm · esc to cancel"].join("\n");
}

test("what the first real moves between two sign-ins found stays found", async (t) => {
  await t.test("a Claude that tells the terminal nothing is known by its own note for that very program", async () => {
    const { claudeConversationOf } = await import("../src/core/claude-note.js");
    const dir = mkdtempSync(join(tmpdir(), "rex-agents-note-"));
    made.push(dir);
    claudeNote(dir, process.pid, OLD);
    assert.equal(claudeConversationOf(process.pid, [join(dir, "elsewhere"), dir]), OLD);
    assert.equal(claudeConversationOf(process.pid, [join(dir, "elsewhere")]), null);
    // The number is used again once its program is gone: a note left by the one before speaks for nobody.
    claudeNote(dir, process.pid, OLD, { procStart: "1", startedAt: 1000 });
    assert.equal(claudeConversationOf(process.pid, [dir]), null);
    claudeNote(dir, process.pid, OLD, { pid: 1 });
    assert.equal(claudeConversationOf(process.pid, [dir]), null);
    claudeNote(dir, process.pid, "../../etc/passwd");
    assert.equal(claudeConversationOf(process.pid, [dir]), null);
  });

  await t.test("a tab a person started, which no record names, moves by that note; so does the proof of its copy", async () => {
    const w = await world();
    // Nothing registered it, and Claude tells the terminal nothing: the state of a tab somebody typed "claude" in.
    rmSync(join(w.env.REX_AGENTS_STATE_DIR!, "registry"), { recursive: true, force: true });
    await assert.rejects(w.move(), /can't be told for certain/);
    claudeNote(join(w.env.HOME!, ".claude"), process.pid, OLD);
    w.fake.onOpen = (block, command) => {
      const pid = w.stand();
      claudeNote(w.personal, pid, command[command.indexOf("--session-id") + 1]!);
      w.fake.processes.set(block, { foreground: { pid, name: "claude", cwd: w.cwd } });
      w.fake.statuses.set(block, [{ state: "idle", app: "claude-code", owner: { pid } }] as Osc7501Record[]);
      w.fake.screens.set(block, `❯ Fix the billing webhook\n● Done.\n${"─".repeat(40)}\n❯ \n${"─".repeat(40)}\n  ? for shortcuts\n`);
    };
    const moved = await w.move();
    assert.equal(moved.verified, true, moved.oldPaneNote);
    assert.equal(moved.from.conversation, OLD);
    assert.match(moved.to.conversation!, /^[0-9a-f-]{36}$/);
  });

  await t.test("the note is believed over what the pane was started with: a conversation changed inside it is the one that counts", async () => {
    const w = await world({ leased: true });
    claudeNote(join(w.env.HOME!, ".claude"), process.pid, "99999999-2222-4333-8444-555555555555");
    await assert.rejects(w.move(), /Nothing has been said in that pane yet/);
    assert.equal(w.fake.opened.length, 0);
  });

  await t.test("Claude's question about copying to another account is read only where it stands last, whole, with one mark", async () => {
    const { copyQuestion } = await import("../src/core/move.js");
    assert.deepEqual(copyQuestion(copyScreen("copy", 0)), { step: "copy", mail: "me@example.com", at: 0, want: 2 });
    assert.deepEqual(copyQuestion(copyScreen("copy", 2)), { step: "copy", mail: "me@example.com", at: 2, want: 2 });
    assert.deepEqual(copyQuestion(copyScreen("sure", 1)), { step: "sure", mail: "me@example.com", at: 1, want: 0 });
    // The same words higher up are the conversation's own: somebody pasted them, and Claude waits for a prompt.
    assert.equal(copyQuestion(`${copyScreen("copy", 0)}\n${"─".repeat(40)}\n❯ \n${"─".repeat(40)}`), null);
    assert.equal(copyQuestion(`${copyScreen("sure", 1)}\n● Done.`), null);
    // It names one account where it says who is signed in, and another where it offers to copy.
    assert.equal(copyQuestion(copyScreen("copy", 0, "me@example.com", "other@example.com")), null);
    assert.equal(copyQuestion(copyScreen("copy", 0).replace("    Change login", "  ❯ Change login")), null);
    assert.equal(copyQuestion(copyScreen("copy", 0).replace("Exit Claude Code", "Exit")), null);
    assert.equal(copyQuestion("● Done.\n❯ \n"), null);
  });

  const asking = async (mail: string, said = mail) => {
    const w = await world({ leased: true });
    writeFileSync(join(w.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-personal", emailAddress: mail } }));
    const up = w.fake.onOpen!;
    let step: "copy" | "sure" | "in" | "left" = "copy";
    let at = 0;
    let block = "";
    let ready: { screen: string; status: Osc7501Record[] } | undefined;
    const draw = () => {
      if (step === "in") {
        w.fake.screens.set(block, ready!.screen);
        w.fake.statuses.set(block, ready!.status);
      } else if (step !== "left") {
        w.fake.screens.set(block, copyScreen(step, at, said));
        w.fake.statuses.set(block, [{ state: "blocked", kind: "unknown", message: "dialog open", app: "claude-code", owner: ready!.status[0]!.owner }] as unknown as Osc7501Record[]);
      }
    };
    w.fake.onOpen = (opened, command) => {
      up(opened, command);
      block = opened;
      ready = { screen: w.fake.screens.get(opened)!, status: w.fake.statuses.get(opened)! };
      draw();
    };
    w.fake.onKey = (_block, key) => {
      if (key === "down") at = Math.min(at + 1, step === "copy" ? 2 : 1);
      else if (key === "up") at = Math.max(at - 1, 0);
      else if (step === "copy" && at === 2) [step, at] = ["sure", 1];
      else if (step === "sure" && at === 0) step = "in";
      else step = "left";
      draw();
    };
    return w;
  };

  await t.test("the move answers that question in the tab it opened, and says that it did", async () => {
    const w = await asking("me@example.com");
    const moved = await w.move();
    assert.equal(moved.verified, true, moved.oldPaneNote);
    // Down to the third answer and Enter; then up to "Continue" and Enter. Nothing else is pressed.
    assert.deepEqual(w.fake.keys, ["down", "down", "enter", "up", "enter"].map((key) => ({ block: "block:new1", key })));
    assert.match(moved.answered!, /may be copied to me@example\.com: its history goes to that account\. The move answered yes/);
    assert.deepEqual(w.fake.closedBlocks, []);
  });

  await t.test("who is signed in is read inside a folder that was named as a folder, also when it is the usual one", async () => {
    const w = await asking("me@example.com");
    // "personal" is the usual Claude folder, named by its path. Claude then keeps its sign-in inside that folder.
    // The note beside it is the one of whoever uses the folder without naming it: somebody else.
    const usual = join(w.env.HOME!, ".claude");
    const path = getAccountsPath(w.env);
    const note = JSON.parse(readFileSync(path, "utf8"));
    note.profiles.claude.personal.home = usual;
    writeFileSync(path, JSON.stringify(note));
    writeFileSync(join(usual, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-personal", emailAddress: "me@example.com" } }));
    writeFileSync(join(w.env.HOME!, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-company", emailAddress: "boss@example.com" } }));
    const moved = await w.move();
    assert.equal(moved.verified, true, moved.oldPaneNote);
    assert.match(moved.answered!, /may be copied to me@example\.com/);
  });

  await t.test("Enter is pressed only once the mark is seen on the answer that was meant", async () => {
    const w = await asking("me@example.com");
    // A tab that takes no arrow keys: the mark stays on "Exit Claude Code", and Enter there would leave.
    const key = w.fake.onKey!;
    w.fake.onKey = (block, pressed) => {
      if (pressed === "enter") key(block, pressed);
    };
    await assert.rejects(w.move(), /could not be opened on "personal".*It stopped at this/s);
    assert.equal(w.fake.keys.some((one) => one.key === "enter"), false);
  });

  await t.test("a question that names another account than the one signed in to that folder is not answered, and is shown", async () => {
    const w = await asking("me@example.com", "other@example.com");
    await assert.rejects(w.move(), /could not be opened on "personal".*It stopped at this, which the move has no answer to:.*Copy to other@example\.com and continue.*was not touched/s);
    assert.deepEqual(w.fake.keys, []);
    assert.deepEqual(w.fake.closedBlocks, ["block:new1"]);
    // Nor when the folder does not say who is signed in to it.
    const blank = await asking("me@example.com");
    writeFileSync(join(blank.personal, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-personal" } }));
    await assert.rejects(blank.move(), /could not be opened on "personal"/);
    assert.deepEqual(blank.fake.keys, []);
  });

  await t.test("what a harness suggests in faint letters in its input box is not something typed", async () => {
    const { faintComposer } = await import("../src/core/faint.js");
    const rule = "\x1b[38;2;136;136;136m" + "─".repeat(40) + "\x1b[0m";
    const box = (inside: string) => `● Done.\r\n${rule}\r\n❯\u00a0${inside}\r\n${rule}\r\n  ? for shortcuts`;
    assert.equal(faintComposer(box("\x1b[0m\x1b[2mcheck the move status\x1b[0m")), true);
    assert.equal(faintComposer(box("\x1b[0;2mcheck the move status\x1b[0m")), true);
    assert.equal(faintComposer(box("check the move status")), false);
    // Typed letters with the rest of a suggestion after them are somebody's.
    assert.equal(faintComposer(box("che\x1b[2mck the move status\x1b[0m")), false);
    // A colour brings a 2 along that is not "faint".
    assert.equal(faintComposer(box("\x1b[38;2;2;2;2mcheck the move status\x1b[0m")), false);
    assert.equal(faintComposer(box("\x1b[2mcheck\x1b[22m the move")), false);
    // The same written with colons: the 2 at the end of a colour, or after an underline, is not "faint".
    for (const colour of ["\x1b[38:2::100:100:2m", "\x1b[38:2:0:100:100:2m", "\x1b[4:2m", "\x1b[1;4:2m", "\x1b[58:2::2:2:2m"]) {
      assert.equal(faintComposer(box(`${colour}check the move status\x1b[0m`)), false, JSON.stringify(colour));
      assert.equal(faintComposer(box(`${colour}\x1b[2mcheck the move status\x1b[0m`)), true, JSON.stringify(colour));
    }
    // And a colour with colons takes a faint that stood before it neither away nor for its own.
    assert.equal(faintComposer(box("\x1b[2;38:2::100:100:0mcheck the move status\x1b[0m")), true);
    assert.equal(faintComposer(box("")), false);
    assert.equal(faintComposer("● Done.\r\nno input box here"), false);

    const w = await world({ leased: true });
    w.fake.screens.set("block:work", "● Done.\n❯ check the move status\n");
    await assert.rejects(w.move(), /something is typed there and not sent/);
    w.fake.styled.set("block:work", box("\x1b[0m\x1b[2mcheck the move status\x1b[0m"));
    assert.equal((await w.move()).verified, true);
  });

  await t.test("what a person types to the shell from inside the harness is not said to the agent, so it calls no move off", async () => {
    const w = await world();
    w.env.REX_BLOCK = "block:work";
    setTakesOver("personal", true, w.env);
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    const queued = queueSelfMove(w.rex, w.registry, { account: "personal", cli: waiter, env: w.env });
    delete w.env.REX_BLOCK;
    // The command that asked for the move is written down as the person's, and so is what it printed.
    appendFileSync(w.talk, JSON.stringify({ type: "user", cwd: w.cwd, timestamp: new Date().toISOString(), message: { role: "user", content: "<bash-input>rex-agents account move --self personal</bash-input>" } }) + "\n" +
      JSON.stringify({ type: "user", cwd: w.cwd, timestamp: new Date().toISOString(), message: { role: "user", content: "<bash-stdout>Asked for, not done yet.</bash-stdout><bash-stderr></bash-stderr>" } }) + "\n" +
      JSON.stringify({ type: "assistant", cwd: w.cwd, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "The move is asked for." }] } }) + "\n");
    const moved = await waitAndMove(w.rex, w.registry, { blockId: "block:work", requestId: queued.id, pollMs: 60, settleMs: 20, bootTimeoutMs: 8000, env: w.env });
    assert.equal(moved.verified, true);
    assert.equal(readMoveStatus("block:work", w.env)?.state, "moved", String(readMoveStatus("block:work", w.env)?.why));
  });

  await t.test("a Codex tab started without a conversation is told from inside it: Codex names it to the commands it starts", async () => {
    const w = await codexWorld();
    const { readPaneRegistration } = await import("../src/rex/state.js");
    const real = new AdapterRegistry(undefined, { loadUserDeclarative: false });
    const registry = new AdapterRegistry(real.list().map((one) => ({ ...one, resolveBinary: () => ({ executable: process.execPath, prefixArgs: [], source: "path" as const }) })));
    const rex = w.fake as unknown as RexClient;
    rmSync(join(w.env.REX_AGENTS_STATE_DIR!, "registry"), { recursive: true, force: true });
    // From outside nobody can tell, and the answer says what to do about it.
    await assert.rejects(w.move(), /can't be told from outside it.*In that tab, type: !rex-agents account move --self personal/s);
    setTakesOver("personal", true, w.env);
    const waiter = join(w.env.HOME!, "waiter.mjs");
    writeFileSync(waiter, "setTimeout(() => {}, 1200);");
    w.env.REX_BLOCK = "block:work";
    assert.throws(() => queueSelfMove(rex, registry, { account: "personal", cli: waiter, env: w.env }), /can't be told from outside it/);
    // A file that calls itself another conversation is not the one Codex named.
    const other = "99999999-2222-4333-8444-555555555555";
    writeFileSync(join(w.day, `rollout-2026-01-01T00-00-01-${other}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: OLD, cwd: w.cwd } }) + "\n");
    assert.throws(() => queueSelfMove(rex, registry, { account: "personal", cli: waiter, env: { ...w.env, CODEX_THREAD_ID: other } }), /can't be told from outside it/);
    assert.throws(() => queueSelfMove(rex, registry, { account: "personal", cli: waiter, env: { ...w.env, CODEX_THREAD_ID: "not an id" } }), /can't be told from outside it/);
    assert.equal(readPaneRegistration("block:work", undefined, w.env), null);
    const queued = queueSelfMove(rex, registry, { account: "personal", cli: waiter, env: { ...w.env, CODEX_THREAD_ID: OLD } });
    assert.match(queued.id, /^[0-9a-f]{16}$/);
    assert.equal(readPaneRegistration("block:work", undefined, w.env)?.sessionId, OLD);
    assert.equal(readPaneRegistration("block:work", undefined, w.env)?.transcriptPath, w.talk);
    // What was typed to Codex's shell is written down as the person's too, and calls nothing off.
    appendFileSync(w.talk, JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<user_shell_command>\n<command>\nrex-agents account move --self personal\n</command>\n</user_shell_command>" }] } }) + "\n");
    delete w.env.REX_BLOCK;
    await waitAndMove(rex, registry, { blockId: "block:work", requestId: queued.id, pollMs: 60, settleMs: 20, bootTimeoutMs: 3000, env: w.env }).catch(() => undefined);
    assert.doesNotMatch(String(readMoveStatus("block:work", w.env)?.why ?? ""), /Something was said in that pane/);
  });
});
