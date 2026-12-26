/**
 * The programs a program was started from, nearest first, with the words each was started with. `null` where
 * that can't be seen: then nothing is concluded from it, in either direction.
 */

import { spawnSync } from "node:child_process";
import { basename } from "node:path";

export interface Ancestor {
  pid: number;
  words: string[];
}

export function ancestorsOf(pid: number, limit = 32): Ancestor[] | null {
  const out: Ancestor[] = [];
  let at = pid;
  for (let hop = 0; hop < limit && at > 1; hop++) {
    const seen = spawnSync("ps", ["-o", "ppid=,args=", "-p", String(at)], { encoding: "utf8", timeout: 2000 });
    const match = /^\s*(\d+)\s+(.*)$/.exec((seen.stdout ?? "").trim());
    if (seen.status !== 0 || !match) return null;
    if (at !== pid) out.push({ pid: at, words: match[2]!.split(/\s+/) });
    at = Number(match[1]);
  }
  return out;
}

// The programs that are agents themselves. An editor that has one built in is where a person types.
const AGENT = /^(claude|codex|agy|pi|opencode|aider|gemini)$/;
const RUNS_A_SCRIPT = /^(node|bun|deno|python[0-9.]*|sh|bash|zsh|env)$/;
const AGENT_PACKAGE = /@openai\/codex|@anthropic-ai\/|claude-code|pi-coding-agent|opencode|aider/;

/**
 * Whether a program is a coding agent, by what it is and not by what it was handed: the program itself, or the
 * script an interpreter runs. A folder named after an agent that an editor was opened on is not one.
 */
export function isAgent(words: readonly string[]): boolean {
  const program = basename(words[0] ?? "");
  if (AGENT.test(program)) return true;
  if (!RUNS_A_SCRIPT.test(program)) return false;
  const script = words.slice(1).find((word) => !word.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  if (!script) return false;
  return AGENT.test(basename(script).replace(/\.[cm]?js$/, "")) || AGENT_PACKAGE.test(script);
}

/** What an agent's own shell carries, whatever it was started from. Names only. */
const AGENT_MARKS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "ANTIGRAVITY_AGENT", "REX_AGENTS_DEPTH"];

/**
 * Whether this command was started by a coding agent: the agent's name, `unknown` where the programs it was
 * started from can't be seen, or `null` when every one of them was seen and none is an agent.
 */
export function startedByAnAgent(env: NodeJS.ProcessEnv = process.env): string | null {
  const mark = AGENT_MARKS.find((name) => env[name]?.trim());
  if (mark) return mark;
  const above = ancestorsOf(process.pid);
  if (!above) return "unknown";
  const found = above.find((one) => isAgent(one.words));
  return found ? basename(found.words[0] ?? "an agent") : null;
}

/** Whether this command runs under that program: itself, or started from it. `null` where that can't be seen. */
export function runsUnder(pid: number): boolean | null {
  if (pid === process.pid) return true;
  const above = ancestorsOf(process.pid);
  return above ? above.some((one) => one.pid === pid) : null;
}
