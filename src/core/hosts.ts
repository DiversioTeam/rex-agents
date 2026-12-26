import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RexClient, RexHostEntry } from "../rex/client.js";
import { addressesOf, hasOtherWay, isConfirmedBlockMissingError, resolveRexBinary, sameMachineAs, shortProblem } from "../rex/client.js";
import { getStateRoot, readJsonIfExists, withFileMutex, writePrivateJson } from "../rex/state.js";
import { sanitizeSingleLine } from "../security/redact.js";
import { checkReport, gpusFromNvidia, IN_WINDOWS, type MachineReport, projectMark, readCard } from "./machine.js";

export type HostState =
  /** Answered just now. */
  | "up"
  /** Its Rex answered, but nothing could look around there. `problem` says why. */
  | "limited"
  /** No answer. `report` is what it said last time, if it ever did. */
  | "away";

export interface HostView {
  /** What --host takes. "local" for this machine when Rex has no label for it. */
  label: string;
  thisMachine: boolean;
  state: HostState;
  /** Another label with the same address, so it was looked at there. */
  sameAs?: string;
  /** Something about who answered that a person should know. */
  warning?: string;
  endpoints: string[];
  problem?: string;
  report: MachineReport | null;
  /** When the report was read. Older than now for a machine that is away. */
  seenAt: string | null;
}

interface Remembered {
  hostId?: string;
  /** The addresses Rex had for it. Under other addresses the name may mean another machine. */
  endpoints?: string[];
  seenAt: string;
  /** When the question was asked. Of two answers the one asked for later is the newer one, however long either took. */
  askedAt?: string;
  report: MachineReport;
}

const BLOCK_LABEL = "rex-agents hosts";
/** For everything about one machine, from the first question to the last. */
const QUICK_MS = 15_000;
const FULL_MS = 30_000;
/** Machines looked at together, so a long list doesn't load this one. */
const TOGETHER = 8;

/** Without making the folder: help reads this, and help writes nothing. */
function memoryPath(env: NodeJS.ProcessEnv): string {
  const root = env.REX_AGENTS_STATE_DIR?.trim() || join(env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state"), "rex-agents");
  return join(root, "hosts.json");
}

type SavedHosts = { labels?: unknown; hosts?: Record<string, { hostId?: unknown; endpoints?: unknown; askedAt?: unknown; seenAt?: unknown; report?: unknown }> };

/** What each machine said last, for machines that are away. Checked again, because it is a file. */
export function rememberedHosts(env: NodeJS.ProcessEnv = process.env): Map<string, Remembered> {
  const known = new Map<string, Remembered>();
  for (const [label, entry] of Object.entries(readJsonIfExists<SavedHosts>(memoryPath(env))?.hosts ?? {})) {
    const report = checkReport(entry?.report);
    if (!report || typeof entry.seenAt !== "string" || Number.isNaN(Date.parse(entry.seenAt))) continue;
    known.set(label, { report, seenAt: entry.seenAt, ...(typeof entry.hostId === "string" ? { hostId: entry.hostId } : {}),
      ...(typeof entry.askedAt === "string" ? { askedAt: entry.askedAt } : {}),
      ...(Array.isArray(entry.endpoints) ? { endpoints: entry.endpoints.filter((address): address is string => typeof address === "string") } : {}) });
  }
  return known;
}

/** The names in Rex's list when it was last read, for help. They are this person's own words, not another machine's. */
export function rememberedLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  const { labels } = readJsonIfExists<SavedHosts>(memoryPath(env)) ?? {};
  return Array.isArray(labels) ? labels.filter((label): label is string => typeof label === "string").map((label) => sanitizeSingleLine(label, 60)).filter(Boolean) : [];
}

/** Changes the remembered machines while no other rex-agents does, starting from what is there now. */
async function remember(env: NodeJS.ProcessEnv, labels: readonly string[], change: (known: Map<string, Remembered>) => void): Promise<void> {
  try {
    const lock = join(getStateRoot(env), "hosts.lock");
    await withFileMutex(lock, () => {
      const known = rememberedHosts(env);
      change(known);
      writePrivateJson(memoryPath(env), { version: 1, labels, hosts: Object.fromEntries(known) });
    });
  } catch {
    // Remembering is a convenience. A read-only state folder must not hide the answers.
  }
}

/**
 * Runs on the other machine, in a block no window shows. First come a few facts every Linux and Mac can give at once,
 * so a machine that is too busy for more still says that it is busy, then the ones a disk or a card can hold up. Then
 * rex-agents there describes the machine, if it is installed and new enough. The last line keeps the answer readable until the asker closes the block, or closes it
 * when the asker is gone. A command that hangs is ended after a while too, so nothing stays behind.
 */
export const LOOK_AROUND = String.raw`mark=$1; shift
self=$$; (sleep 45; kill -9 $self) >/dev/null 2>&1 & guard=$!
PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/share/pnpm:$HOME/.local/share/pnpm/bin"; export PATH
say() { printf '%s %s ' "$mark" "$1"; base64 | tr -d '\r\n'; printf ' %s\n' "$mark"; }
one() { head -n1 | tr -d '\r\n'; echo; }
basic() {
  system=$(uname -s); echo "$system"
  if [ "$system" = Darwin ]; then
    echo "macOS $(sw_vers -productVersion)" | one
    load=$(sysctl -n vm.loadavg | cut -d' ' -f2)
    memory=$(vm_stat | awk -v t="$(sysctl -n hw.memsize)" '/page size of/{p=$8;n++}/^Pages wired/{w=$4;n++}/^Pages occupied/{c=$5;n++}/^Anonymous/{a=$3;n++}/^Pages purgeable/{g=$3;n++}END{u=a-g; if(u<0)u=0; f=t-(w+c+u)*p; if(f<0)f=0; if(n==5&&t>0)printf "%d %d",f/1024,t/1024}')
  else
    (ID=linux; VERSION_ID=; . /etc/os-release 2>/dev/null; echo "$ID $VERSION_ID") | one
    load=$(cut -d' ' -f1 /proc/loadavg)
    memory=$(awk '/^MemAvailable:/{f=$2}/^MemTotal:/{t=$2}END{print f" "t}' /proc/meminfo)
  fi
  uname -m | one
  { getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || sysctl -n hw.ncpu; } | one
  echo "$load" | one; echo "$memory" | one
  uname -r | one
}
more() {
  for t in rex-agents claude codex agy pi opencode aider git node python3 docker nvidia-smi xcodebuild; do p=$(command -v $t 2>/dev/null) && echo "tool $t=$p"; done
  echo "disk $(df -Pk "$HOME" | awk 'NR==2{for(i=2;i<=NF;i++)if($i~/%$/){print $(i-1);exit}}')"
  if [ "$(uname -s)" = Linux ]; then
    s=/usr/lib/wsl/lib/nvidia-smi; [ -x $s ] || s=$(command -v nvidia-smi)
    if [ -z "$s" ]; then echo "gpu looked"
    else g=$(timeout 4 "$s" --query-gpu=name,memory.free --format=csv,noheader) && { echo "$g" | sed 's/^/gpu /'; echo "gpu looked"; }; fi
  fi
}
(LC_ALL=C; export LC_ALL; basic) 2>/dev/null | say basic
(LC_ALL=C; export LC_ALL; more) 2>/dev/null | say more
if command -v rex-agents >/dev/null 2>&1; then
  echo "version $(rex-agents --version 2>/dev/null | head -n1)" | say version
  # Ended by its own number when it hangs, first with time to end what it started. What it was asked for must not go on after the asker has left.
  { rex-agents hosts --here --json "$@" 2>/dev/null & it=$!
    (sleep 25; kill $it; sleep 2; kill -9 $it) >/dev/null 2>&1 & limit=$!
    wait $it; kill $limit 2>/dev/null; } 2>/dev/null | say full
fi
echo "$mark done $mark"
sleep 20; kill $guard 2>/dev/null; exit 0`;

/** The answer of the few shell commands above: one fact on each line, then what was found. */
export function readBasicAnswer(basic: string, more = "", takenAt = new Date().toISOString()): MachineReport | null {
  const [system, name, arch, cores, load, memory, release] = basic.split("\n").map((row) => row.trim());
  const number = (value: string | undefined) => (value && Number.isFinite(Number(value)) ? Number(value) : null);
  const gb = (kb: number | null) => (kb === null ? null : Math.round((kb / 1024 ** 2) * 10) / 10);
  const [free, total] = (memory ?? "").split(" ").map((part) => gb(number(part)));
  const wsl = /microsoft/i.test(release ?? "");
  const found = more.split("\n").map((row) => row.trim());
  const rows = (kind: string) => found.filter((row) => row.startsWith(`${kind} `)).map((row) => row.slice(kind.length + 1));
  const tools = rows("tool").map((row) => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)] as const);
  const gpus = rows("gpu");
  const report = checkReport({
    version: 1, takenAt, detail: "basic", toolVersion: null, name: "", purpose: "", os: name && system !== "Darwin" ? name[0]!.toUpperCase() + name.slice(1) : name || system, arch,
    cores: number(cores), load: number(load), memoryGb: { free, total },
    // Inside Windows this figure isn't the space there really is.
    diskFreeGb: wsl ? null : gb(number(rows("disk")[0])), notes: wsl ? [IN_WINDOWS] : [],
    gpus: gpus.includes("looked") ? gpusFromNvidia(gpus.join("\n")) : null, power: null,
    tools: tools.map(([tool]) => tool), harnesses: Object.fromEntries(tools.map(([tool, path]) => [tool, [path]])), agents: null, signIns: null, usage: null, project: null,
  });
  return usable(report) ? report : null;
}

/** Enough to say something about the machine. Anything less must not replace a better answer. */
function usable(report: MachineReport | null): report is MachineReport {
  return report !== null && (report.cores !== null || report.memoryGb !== null || report.load !== null);
}

/** What rex-agents there left out is still known when the shell commands found it. */
function filledIn(report: MachineReport, facts: MachineReport): MachineReport {
  return {
    ...report,
    os: report.os || facts.os, arch: report.arch || facts.arch, cores: report.cores ?? facts.cores, load: report.load ?? facts.load,
    memoryGb: report.memoryGb ?? facts.memoryGb, diskFreeGb: report.diskFreeGb ?? facts.diskFreeGb, gpus: report.gpus ?? facts.gpus,
    tools: report.tools.length ? report.tools : facts.tools, harnesses: { ...facts.harnesses, ...report.harnesses },
  };
}

export interface Look {
  report: MachineReport | null;
  problem?: string;
  /** Nothing more will come, so nobody waits for a better answer. */
  done: boolean;
}

/** What has arrived so far. */
export function readLookAround(screen: string, mark: string): Look {
  // A real answer has a few thousand letters.
  if (screen.length > 1_000_000) return { report: null, problem: "its answer is far too long", done: true };
  const flat = screen.replace(/\r?\n/g, "");
  const part = (kind: string) => {
    const packed = new RegExp(`${mark} ${kind} ([A-Za-z0-9+/=]*) ${mark}`).exec(flat)?.[1];
    return packed === undefined ? undefined : Buffer.from(packed, "base64").toString("utf8");
  };
  const done = flat.includes(`${mark} done ${mark}`);
  const [basic, more, version, full] = [part("basic"), part("more"), part("version"), part("full")];
  let answer: unknown;
  try {
    answer = full ? JSON.parse(full) : undefined;
  } catch {
    // An older rex-agents, or one that failed. The basic facts stand.
  }
  const report = checkReport(answer);
  const facts = basic === undefined ? null : readBasicAnswer(basic, more);
  if (usable(report) && report.detail === "full") return { report: facts ? filledIn(report, facts) : report, done: true };
  if (!facts) return { report: null, done, ...(done ? { problem: "its answer can't be read" } : {}) };
  const format = (answer as { version?: unknown } | null | undefined)?.version;
  const newer = typeof format === "number" && format > 1;
  return {
    report: checkReport({ ...facts, toolVersion: version?.replace(/^version /, "").trim() })!,
    done: done || full !== undefined,
    ...(newer ? { problem: "rex-agents there is newer: update it on this machine to see more" } : {}),
  };
}

/** Said to the person as it is. */
class CannotLook extends Error {}

class TooLong extends Error {
  override message = "it took too long";
}

type Rex = (args: readonly string[]) => Promise<string>;

/** Rex on one machine. All calls share one deadline, however many there are. */
function rexOn(binary: string, label: string, env: NodeJS.ProcessEnv, until: number): Rex {
  return (args) =>
    new Promise((done, fail) => {
      const timeout = Math.min(10_000, until - Date.now());
      if (timeout <= 0) return fail(new TooLong());
      execFile(binary, ["--server", label, "--autostart=false", ...args], { env, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => (err ? fail(err.killed ? new TooLong() : new Error(stderr.trim() || err.message)) : done(stdout))).stdin?.end();
    });
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const ID = /^[a-z]+:[A-Za-z0-9.-]{1,80}$/;

/** Runs a command on the other machine in a block no window shows, and reads its screen until `read` has all it needs. */
async function runThere<T extends { done: boolean; worthKeeping?: boolean }>(rex: Rex, cleanUp: Rex, command: readonly string[], until: number, read: (screen: string) => T): Promise<T | undefined> {
  const sessions = (JSON.parse(await rex(["ls", "--json"])) as { sessions?: Array<{ session_id?: string }> }).sessions ?? [];
  const session = sessions[0]?.session_id;
  if (!session) throw new CannotLook("no Rex session is open there, so nothing can look around");
  // IDs go back to Rex as arguments, so they must not look like options.
  if (!ID.test(session)) throw new CannotLook("its Rex gave an answer that can't be used");
  const options = {
    command,
    // Wide enough that a long answer isn't cut into thousands of rows.
    size: { columns: 1000, rows: 50 },
    exit: { on_completion: true, quick_exit_threshold_ms: 0 },
  };
  const made = await rex(["api", "call", "session.new_block",
    JSON.stringify({ session_id: session, flavor: "com.superlogical.terminal.shell", label: BLOCK_LABEL, options })]);
  const block = (JSON.parse(made) as { block_id?: string }).block_id;
  if (!block || !ID.test(block)) throw new CannotLook("Rex there opened no block");
  let last: T | undefined;
  try {
    // A machine that is slow to answer is asked less and less often.
    for (let wait = 120; Date.now() < until; wait = Math.min(1_000, wait * 1.5)) {
      try {
        last = read(await rex(["capture", "-s", session, "-b", block, "--unwrap"]));
      } catch (err) {
        if (last && last.worthKeeping) break;
        // The block ends without an answer when nothing there can run the commands, as on Windows without sh.
        if (isConfirmedBlockMissingError(err)) throw new CannotLook("nothing there could look around: it needs a Unix shell");
        throw err;
      }
      if (last.done) return last;
      await pause(wait);
    }
    return last;
  } finally {
    // It would close by itself. This is only sooner.
    await cleanUp(["block", "close", block]).catch(() => {});
  }
}

const newMark = () => `look-${randomBytes(6).toString("hex")}`;

async function lookAround(rex: Rex, cleanUp: Rex, args: readonly string[], until: number): Promise<Look> {
  const mark = newMark();
  let best: Look = { report: null, problem: "it took too long to look around", done: true };
  try {
    await runThere(rex, cleanUp, ["sh", "-c", LOOK_AROUND, "rex-agents", mark, ...args], until, (screen) => {
      const look = readLookAround(screen, mark);
      if (look.done) best = look;
      else if (look.report) best = { ...look, problem: "it was too busy to say more in time" };
      return { ...look, worthKeeping: look.report !== null };
    });
  } catch (err) {
    if (err instanceof CannotLook) return { report: null, problem: err.message, done: true };
    if (!best.report) throw err;
  }
  return best;
}

const FIND_FOLDER = String.raw`mark=$1; self=$$; (sleep 45; kill -9 $self) >/dev/null 2>&1 & guard=$!
if cd -- "$2" 2>/dev/null; then printf '%s yes ' "$mark"; pwd -P | base64 | tr -d '\r\n'; else printf '%s no ' "$mark"; fi
printf ' %s\n' "$mark"; sleep 20; kill $guard 2>/dev/null; exit 0`;

/** Where a folder on another machine really is, null when it can't be opened there, undefined when nothing could look. */
export async function findFolderOnHost(label: string, folder: string, binary: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null | undefined> {
  const until = Date.now() + QUICK_MS;
  const mark = newMark();
  try {
    const found = await runThere(rexOn(binary, label, env, until), rexOn(binary, label, env, until + 3_000), ["sh", "-c", FIND_FOLDER, "rex-agents", mark, folder], until, (screen) => {
      const [, answer, packed = ""] = new RegExp(`${mark} (yes|no) ([A-Za-z0-9+/=]*) ${mark}`).exec(screen.replace(/\r?\n/g, "")) ?? [];
      return { done: Boolean(answer), answer, path: Buffer.from(packed, "base64").toString("utf8").replace(/\n$/, "") };
    });
    if (found?.answer === "no") return null;
    return found?.path.startsWith("/") && !/[\0-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(found.path) ? found.path : undefined;
  } catch {
    return undefined;
  }
}

/** A report as other programs and agents get it: which harnesses are there, without paths another machine wrote. */
export function forAgents(report: MachineReport | null) {
  return report && { ...report, harnesses: Object.keys(report.harnesses) };
}

/** Runs the same thing for every item, a few at a time. */
async function each<T, R>(items: readonly T[], work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(TOGETHER, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  }));
  return results;
}

interface Answer { view: HostView; askedAt: string; id?: string }

export interface ReadHostsOptions {
  /** Only this machine, with sign-ins, plan usage and the project. */
  only?: string;
  /** The repository to look for there, as `repositoryKey` writes it. */
  project?: string | null;
  /** This machine's own report. Asked for only once the name is known to be right. */
  self: (salt: string) => Promise<MachineReport>;
  /** Rex's list, when the caller has it already. */
  hosts?: readonly RexHostEntry[];
  env?: NodeJS.ProcessEnv;
  rexBinary?: string;
}

/**
 * Every machine Rex knows, asked at the same time. One that doesn't answer never hides the others, and neither does one
 * that claims to be another: only Rex's own list on this machine decides which labels belong together.
 */
export async function readHosts(rex: RexClient, opts: ReadHostsOptions): Promise<{ machines: HostView[]; self: MachineReport }> {
  const env = opts.env ?? process.env;
  const who = rex.whoami();
  const hosts = opts.hosts ?? rex.listHosts?.().hosts ?? [];
  const wanted = opts.only?.trim().toLowerCase();
  const isHere = (host: RexHostEntry) => host.this_machine === true || (host.host_id !== undefined && host.host_id === who.host_id);
  const here = hosts.find(isHere);
  const named = hosts.filter((host) => !wanted || host.label.toLowerCase() === wanted);
  const wantsSelf = !wanted || wanted === "local" || named.some(isHere) || (!named.length && readCard(env).name.toLowerCase() === wanted);
  const asked = named.filter((host) => !isHere(host));
  if (!wantsSelf && !asked.length) throw new UnknownHostError(opts.only!, hosts.map((host) => host.label));

  const binary = opts.rexBinary ?? resolveRexBinary(env);
  const salt = randomBytes(8).toString("hex");
  const own = opts.self(salt);
  // Never unhandled while the other machines are still being asked.
  own.catch(() => {});
  const args = wanted ? ["--full", "--salt", salt, ...(opts.project ? ["--project", projectMark(salt, opts.project)] : [])] : [];
  const limit = wanted ? FULL_MS : QUICK_MS;
  const remembered = rememberedHosts(env);

  const started = new Date().toISOString();
  const said = (err: unknown) => (err instanceof TooLong ? err.message : shortProblem(err));
  const base = (host: RexHostEntry) => ({ label: host.label, thisMachine: false, endpoints: addressesOf(host) });
  const lookAt = async (host: RexHostEntry): Promise<Answer> => {
    const askedAt = new Date().toISOString();
    const until = Date.now() + limit;
    const call = rexOn(binary, host.label, env, until);
    const kept = remembered.get(host.label);
    // What the old machine said must not stand for a new one under the same name.
    const last = kept && (!host.host_id || host.host_id === kept.hostId) && (kept.endpoints ?? []).join() === addressesOf(host).join() ? kept : undefined;
    let id: string;
    try {
      const given = (JSON.parse(await call(["whoami", "--json"])) as { host_id?: unknown }).host_id;
      id = typeof given === "string" && /^[A-Za-z0-9:._-]{1,128}$/.test(given) ? given : "";
    } catch (err) {
      return { askedAt, view: { ...base(host), state: "away", problem: said(err), report: last?.report ?? null, seenAt: last?.seenAt ?? null } };
    }
    const moved = host.host_id && id && host.host_id !== id ? "This address now leads to another machine than the one that was added to Rex under this name." : "";
    const same = id && last?.hostId === id ? last : undefined;
    let look: Look;
    try {
      look = await lookAround(call, rexOn(binary, host.label, env, until + 3_000), args, until);
    } catch (err) {
      look = { report: null, problem: said(err), done: true };
    }
    return { id, askedAt, view: {
      ...base(host), ...(moved ? { warning: moved } : {}), ...(look.problem ? { problem: look.problem } : {}),
      ...(look.report ? { state: "up", report: look.report, seenAt: new Date().toISOString() } : { state: "limited", report: same?.report ?? null, seenAt: same?.seenAt ?? null }),
    } };
  };
  const twins = new Map(asked.flatMap((host, index) => {
    const twin = sameMachineAs(host, asked.slice(0, index));
    return twin ? [[host, twin] as const] : [];
  }));
  const looked = new Map<RexHostEntry, Answer>();
  await each(asked.filter((host) => !twins.has(host)), async (host) => looked.set(host, await lookAt(host)));
  await each([...twins], async ([host, twin]) => {
    const other = looked.get(twin) ?? [...looked].find(([seen]) => sameMachineAs(host, [seen]))?.[1];
    // Its own further addresses may still work, or lead to the right machine when the first way led to a wrong one.
    if (!other || (host.host_id && other.id !== undefined && other.id !== host.host_id) || (other.view.state === "away" && hasOtherWay(host, twin))) looked.set(host, await lookAt(host));
    else looked.set(host, { askedAt: other.askedAt, view: { ...base(host), sameAs: other.view.label, state: other.view.state, report: null, seenAt: null } });
  });
  const answers = asked.map((host) => looked.get(host)!);

  // Any machine can say any ID. Both stay visible, and the person hears about it.
  for (const [index, { id, view }] of answers.entries()) {
    if (!id) continue;
    const other = id === who.host_id ? "this machine" : answers.find((answer, at) => at !== index && answer.id === id)?.view.label;
    if (other) view.warning ??= `It gives the same ID as ${other}: a second way to reach it, or a machine posing as it.`;
  }

  const labels = hosts.map((host) => host.label);
  await remember(env, hosts.filter((host) => !isHere(host)).map((host) => host.label), (known) => {
    // Another rex-agents may have looked in the meantime. What was asked for last stays.
    const askedAfter = (label: string, time: string) => Date.parse(known.get(label)?.askedAt ?? "") > Date.parse(time);
    for (const label of known.keys()) if (!labels.includes(label) && !askedAfter(label, started)) known.delete(label);
    for (const { id, view, askedAt } of answers) {
      if (view.sameAs || askedAfter(view.label, askedAt)) continue;
      // The few facts of a machine that was too busy don't replace what it said in full before.
      if (view.problem && view.report?.detail === "basic" && id && known.get(view.label)?.hostId === id) continue;
      if (view.state === "up" && view.report) {
        // Whether a project is there and which logins are the same was only true for this question.
        const signIns = view.report.signIns?.map(({ account: _, ...login }) => login) ?? null;
        known.set(view.label, { ...(id ? { hostId: id } : {}), endpoints: view.endpoints, askedAt, seenAt: view.seenAt!, report: { ...view.report, signIns, project: null } });
      } else if (id !== undefined && known.get(view.label)?.hostId !== id) known.delete(view.label);
    }
  });
  const self = await own;
  const mine: HostView = { label: here?.label ?? "local", thisMachine: true, state: "up", endpoints: here ? addressesOf(here) : [], report: self, seenAt: self.takenAt };
  return { self, machines: [...(wantsSelf ? [mine] : []), ...answers.map((answer) => answer.view)] };
}

/** How a harness is started on another machine. Without one: whether the machine was seen without it, or was not seen. */
export interface HarnessOnHost {
  start?: string[];
  /** The machine answered in full and has no such program where programs are looked for. */
  notInstalled?: boolean;
  /** What stopped the look, in the words a person is told. */
  problem?: string;
}

/**
 * Where a harness starts on another machine. Known from the last look around if it is still the same machine,
 * otherwise one look finds out. Without a start, the answer says whether the harness isn't installed there or
 * the look could not be made.
 */
export async function findHarnessOnHost(label: string, hostId: string, harness: string, binary: string, env: NodeJS.ProcessEnv = process.env): Promise<HarnessOnHost> {
  const known = [...rememberedHosts(env)].find(([name]) => name.toLowerCase() === label.toLowerCase())?.[1];
  // A day later the program may have moved.
  if (known?.hostId && known.hostId === hostId && Date.now() - Date.parse(known.seenAt) < 24 * 3_600_000 && known.report.harnesses[harness]) return { start: known.report.harnesses[harness] };
  const until = Date.now() + QUICK_MS;
  try {
    const look = await lookAround(rexOn(binary, label, env, until), rexOn(binary, label, env, until + 3_000), [], until);
    const start = look.report?.harnesses[harness];
    if (start) return { start };
    // Only an answer that came to its end says what is not there.
    return look.report && look.done ? { notInstalled: true } : { problem: look.problem ?? "it took too long to look around" };
  } catch (err) {
    return { problem: err instanceof TooLong ? "it took too long to look around" : "it could not be reached" };
  }
}

/** The one name that differs by a letter or two, or starts the same. */
export function closestName(name: string, known: readonly string[]): string | undefined {
  const a = name.toLowerCase();
  const distance = (b: string) => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length]!;
  };
  const near = known.filter((label) => {
    const b = label.toLowerCase();
    return distance(b) <= Math.max(1, Math.floor(b.length / 4)) || (a.length >= 3 && b.startsWith(a));
  });
  return near.length === 1 ? near[0] : undefined;
}

export class UnknownHostError extends Error {
  readonly code = "UNKNOWN_HOST";
  constructor(name: string, known: readonly string[]) {
    const near = closestName(name, known);
    super(`No machine is called "${sanitizeSingleLine(name, 60)}". ${near ? `Did you mean ${sanitizeSingleLine(near, 60)}? ` : ""}${known.length ? `Known: ${known.map((label) => sanitizeSingleLine(label, 60)).join(", ")}.` : "Rex knows no other machine yet. Add one with `rex hosts add LABEL ADDRESS`."}`);
    this.name = "UnknownHostError";
  }
}
