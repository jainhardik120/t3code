import type {
  AgentActivityProcess,
  AgentActivityThread,
  HostResourcesSnapshot,
  TurnItemId,
} from "@t3tools/contracts";
import type { ShellStep } from "@t3tools/shared/shellCommand";
import * as DateTime from "effect/DateTime";

export type AgentActivityThreadSample = AgentActivityThread & { readonly readAtMs: number };

export function formatActivityBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

/**
 * Whole-machine load in two lines. "In use" is total minus the kernel's MemAvailable, so it
 * leaves out cache Linux can drop; "available" is that MemAvailable.
 */
export function formatHostUsage(host: HostResourcesSnapshot): readonly [string, string] {
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  const inUse = Math.max(0, host.totalMemoryBytes - host.availableMemoryBytes);
  const cpu = host.cpuUtilization === null ? "–" : `${Math.round(host.cpuUtilization * 100)}%`;
  const swap =
    host.swapTotalBytes !== undefined && host.swapFreeBytes !== undefined && host.swapTotalBytes > 0
      ? ` · swap ${gb(host.swapTotalBytes - host.swapFreeBytes)} / ${gb(host.swapTotalBytes)} GB`
      : "";
  return [
    `CPU ${cpu} · RAM ${gb(inUse)} GB in use`,
    `${gb(host.availableMemoryBytes)} GB available${swap}`,
  ];
}

export function formatActivityCpu(percent: number): string {
  return `${percent >= 10 ? Math.round(percent) : percent.toFixed(1)}%`;
}

/** "releases in 24m" for a warm session, null while a turn runs. */
export function formatSessionRelease(thread: AgentActivityThread, nowMs: number): string | null {
  const releaseAt = thread.session?.releaseAt;
  if (!releaseAt || thread.session?.busy) return null;
  const minutes = Math.max(0, Math.round((DateTime.toEpochMillis(releaseAt) - nowMs) / 60_000));
  const when = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
  return thread.session.pinned ? `kept for background work, up to ${when}` : `releases in ${when}`;
}

/**
 * T3's launcher leaves a subshell that kills the agent's process group if the server goes
 * away (process/agentScope.ts). Signaling it stops the agent; Stop does that cleanly.
 */
export function isAgentGuardProcess(process: AgentActivityProcess): boolean {
  return process.command.includes("kill -TERM 0") && process.command.includes("trap ''");
}

/**
 * The command an agent shell runs: Claude wraps it as `eval '…'` after a snapshot
 * loader, other agents pass it to `sh -c`/`bash -lc`. Null for any other process.
 */
export function agentShellCommand(process: AgentActivityProcess): string | null {
  const command = process.command;
  const evaled = /\beval '((?:[^']|'\\'')*)'/.exec(command);
  if (evaled) return evaled[1]!.replaceAll("'\\''", "'");
  const direct = /^(?:\S*\/)?(?:ba|z)?sh -l?c (.+)$/s.exec(command);
  return direct ? direct[1]! : null;
}

/** Agent shells wrap each command in a snapshot loader; show the command itself. */
export function agentProcessLabel(process: AgentActivityProcess): string {
  if (isAgentGuardProcess(process)) return "T3 process guard";
  const command = process.command || process.name;
  const shell = /\beval '/.test(command) ? agentShellCommand(process) : null;
  if (shell !== null) return `$ ${shell}`;
  if (/^(\S*\/)?claude(\s|$)/.test(command)) {
    const model = /--model\s+(\S+)/.exec(command)?.[1];
    return model ? `claude · ${model.replace(/^claude-/, "")}` : "claude";
  }
  const npx = /npm exec (\S+)/.exec(command)?.[1];
  if (npx) return `mcp: ${npx.replace(/@[^@/]*$/, "")}`;
  const [bin = "", ...rest] = command.split(/\s+/);
  return [bin.split("/").pop(), ...rest].join(" ");
}

export type AgentProcessCommandItem = NonNullable<AgentActivityProcess["commandItem"]>;

export interface AgentProcessNode {
  readonly process: AgentActivityProcess;
  /** The transcript command this process runs or descends from. */
  readonly commandItem: AgentProcessCommandItem | undefined;
  readonly children: ReadonlyArray<AgentProcessNode>;
  /** This process plus every descendant. */
  readonly total: {
    readonly cpuPercent: number;
    readonly residentBytes: number;
    readonly count: number;
  };
}

/** Nests a thread's processes by parent pid; processes whose parent is not listed become roots. */
export function buildAgentProcessTree(
  processes: ReadonlyArray<AgentActivityProcess>,
): ReadonlyArray<AgentProcessNode> {
  const pids = new Set(processes.map((process) => process.pid));
  const childrenOf = new Map<number, AgentActivityProcess[]>();
  for (const process of processes) {
    if (!pids.has(process.ppid) || process.ppid === process.pid) continue;
    const siblings = childrenOf.get(process.ppid) ?? [];
    siblings.push(process);
    childrenOf.set(process.ppid, siblings);
  }
  const build = (
    process: AgentActivityProcess,
    seen: ReadonlySet<number>,
    inherited: AgentProcessCommandItem | undefined,
  ): AgentProcessNode => {
    const nextSeen = new Set(seen).add(process.pid);
    const commandItem = process.commandItem ?? inherited;
    const children = (childrenOf.get(process.pid) ?? [])
      .filter((child) => !nextSeen.has(child.pid))
      .map((child) => build(child, nextSeen, commandItem));
    return {
      process,
      commandItem,
      children,
      total: children.reduce(
        (sum, child) => ({
          cpuPercent: sum.cpuPercent + child.total.cpuPercent,
          residentBytes: sum.residentBytes + child.total.residentBytes,
          count: sum.count + child.total.count,
        }),
        { cpuPercent: process.cpuPercent, residentBytes: process.residentBytes, count: 1 },
      ),
    };
  };
  return processes
    .filter((process) => !pids.has(process.ppid) || process.ppid === process.pid)
    .map((process) => build(process, new Set(), undefined));
}

export function flattenProcessNodes(
  nodes: ReadonlyArray<AgentProcessNode>,
): AgentActivityProcess[] {
  return nodes.flatMap((node) => [node.process, ...flattenProcessNodes(node.children)]);
}

/** The process subtree running a transcript command, with its combined usage; null once it exits. */
export function findCommandProcessNode(
  roots: ReadonlyArray<AgentProcessNode>,
  itemId: TurnItemId,
): AgentProcessNode | null {
  for (const node of roots) {
    if (node.process.commandItem?.itemId === itemId) return node;
    const nested = findCommandProcessNode(node.children, itemId);
    if (nested !== null) return nested;
  }
  return null;
}

type RunStep = Extract<ShellStep, { kind: "run" }>;

/** Run steps keyed by their position (`2`, `3.0`), descending into blocks. */
export function flattenRunSteps(
  steps: ReadonlyArray<ShellStep>,
  prefix = "",
): Array<{ path: string; step: RunStep }> {
  return steps.flatMap((step, index) => {
    const path = `${prefix}${index}`;
    if (step.kind === "run") return [{ path, step }];
    if (step.kind !== "block") return [];
    return [
      ...flattenRunSteps(step.body, `${path}.`),
      ...flattenRunSteps(step.elseBody ?? [], `${path}.e`),
    ];
  });
}

const WRAPPERS = new Set(["nohup", "setsid", "nice", "env", "stdbuf", "time", "timeout"]);

/** A process's argv with launch wrappers (`timeout 250`, `nohup`, `env X=1`) removed. */
function commandWords(process: AgentActivityProcess): string[] {
  const words = process.command.split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    const name = word.split("/").pop()!;
    if (WRAPPERS.has(name)) {
      const isTimeout = name === "timeout";
      index += 1;
      // timeout's duration, env's assignments, and wrapper flags precede the command.
      const isPrefixArgument = (arg: string) =>
        arg.startsWith("-") || arg.includes("=") || (isTimeout && /^\d/.test(arg));
      while (index < words.length && isPrefixArgument(words[index]!)) index += 1;
      continue;
    }
    break;
  }
  return asTypedCommand(words.slice(index));
}

const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader"]);

/**
 * Node CLIs run as `node /…/bin/pnpm -s build`, and npm retitles `npx tsc` to
 * `npm exec tsc`; rewrite both to the words the user typed.
 */
function asTypedCommand(words: string[]): string[] {
  const program = words[0]?.split("/").pop();
  if (program === "npm" && words[1] === "exec") return ["npx", ...words.slice(2)];
  if (program !== "node") return words;
  let index = 1;
  while (words[index]?.startsWith("-")) index += NODE_VALUE_FLAGS.has(words[index]!) ? 2 : 1;
  const script = words[index];
  if (script === undefined) return words;
  const name = script
    .split("/")
    .pop()!
    .replace(/\.[cm]?js$/, "")
    .replace(/-cli$/, "");
  return [name, ...words.slice(index + 1)];
}

/**
 * Which step each process is running: same program, preferring the step whose
 * literal arguments it carries. Expanded `$vars` cannot be compared, so they are skipped.
 */
export function matchProcessesToSteps(
  steps: ReadonlyArray<ShellStep>,
  processes: ReadonlyArray<AgentActivityProcess>,
): Map<AgentActivityProcess, string> {
  const runSteps = flattenRunSteps(steps);
  const matches = new Map<AgentActivityProcess, string>();
  for (const process of processes) {
    const words = commandWords(process);
    const program = words[0]?.split("/").pop();
    if (program === undefined) continue;
    const argv = new Set(words);
    let best: { path: string; score: number } | undefined;
    for (const { path, step } of runSteps) {
      if (step.program !== program) continue;
      const score = step.words
        .slice(1)
        .filter((word) => !word.value.includes("$") && argv.has(word.value)).length;
      if (best === undefined || score > best.score) best = { path, score };
    }
    if (best !== undefined) matches.set(process, best.path);
  }
  // A wrapper (`timeout`) and the program it launched are one run of the step.
  const pathByPid = new Map([...matches].map(([process, path]) => [process.pid, path]));
  for (const [process, path] of matches) {
    if (pathByPid.get(process.ppid) === path) matches.delete(process);
  }
  return matches;
}
