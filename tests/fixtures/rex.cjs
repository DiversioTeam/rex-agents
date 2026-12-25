#!/usr/bin/env node
// A single Antigravity pane, with the Rex 1.0.1 argument boundary.
const fs = require("node:fs");
const { LOG, FAULT } = process.env;
const argv = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(LOG, JSON.stringify({ args: argv, input }) + "\n");
function reject(reason) {
  console.error("Error: " + reason);
  process.exit(2);
}
if (argv.includes("--submit")) reject("unknown flag: --submit");
const args = argv[0] === "--server" ? argv.slice(2) : argv;
const out = (value) => console.log(JSON.stringify(value));
const session_id = "session:target";
const block_id = "block:target";
const pid = Number(process.env.FAKE_PID) || process.ppid;
const pasted = fs.existsSync(LOG + ".paste");
switch (args[0]) {
  case "do":
    if (FAULT !== "batch") reject("no scripting");
    out({ session_id, windows: {}, blocks: [{ block_id }], panes: {
      [block_id]: { process: { ancestors: {} }, status: {}, resume: {}, title: "" }
    } });
    break;
  case "events": {
    if (FAULT !== "stream") reject("no streaming");
    const event = { type: "session_event", payload: { session_id, event: {
      type: "block_event", payload: { name: "program_status_changed", block_id }
    } } };
    const line = JSON.stringify(event);
    console.log("invalid json");
    console.log(line.replace(block_id, "block:other"));
    process.stdout.write(line.slice(0, 12));
    setTimeout(() => console.log(line.slice(12)), 100);
    setTimeout(() => process.exit(0), 5000);
    break;
  }
  case "whoami": out({ instance_id: FAULT === "trust" && argv[0] === "--server" ? "remote-test" : "test", host_id: "home", session_id }); break;
  case "ls": out({ sessions: [{ session_id }] }); break;
  case "session": out({ session_id }); break;
  case "window": out({ block_ids: [block_id] }); break;
  case "block":
    if (args[1] === "ls") out({ blocks: [{ block_id, creator_name: "com.superlogical.terminal" }] });
    else if (args.at(-1) === "process") out({ foreground: { pid, name: "agy", cwd: process.cwd() } });
    else if (args.at(-1) === "program_status") out({ records: [{ owner: { pid }, state: "idle", app: "antigravity" }] });
    else if (args.at(-1) === "modes") out({ modes: [{ number: 2004, set: FAULT !== "raw" }] });
    else out({});
    break;
  case "skill": console.log("current"); break;
  case "api":
    if (args[1] === "describe") out({ name: "block.event", description: FAULT === "unsupported" ? "key" : "paste" });
    else if (args.includes("--help")) console.log("read from stdin");
    else if (args.join(" ") === "api call block.event -") {
      if (FAULT === "paste") reject("paste rejected");
      fs.writeFileSync(LOG + ".paste", JSON.parse(input).event.payload.text);
      out({});
    } else reject("unexpected api command");
    break;
  case "capture": {
    let text = FAULT === "trust" ? "Yes, I trust this folder" : FAULT === "draft" ? "keep this draft" : "";
    if (pasted) {
      text = fs.readFileSync(LOG + ".paste", "utf8");
      if (FAULT === "slow" && !fs.existsSync(LOG + ".seen")) {
        fs.writeFileSync(LOG + ".seen", "");
        text = text.slice(0, 15);
      }
    }
    console.log("──────────\n> " + text + "\n──────────");
    if (pasted && FAULT === "dialog") console.log("Allow this action?");
    break;
  }
  case "send-key":
    if (args.includes("--help")) console.log(FAULT === "no-key" ? "" : "--session --block");
    else if (FAULT === "enter") reject("Enter failed");
    break;
  default: reject("unexpected Rex command");
}
