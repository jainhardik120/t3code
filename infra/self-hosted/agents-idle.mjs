#!/usr/bin/env node
// Prints why T3's agents are busy, or "idle". Exit 0 idle, 1 busy, 2 could not tell.
// Used by release.sh --when-idle. Reads GET /api/orchestration/activity, so it needs a
// bearer token with orchestration:read: T3_ACTIVITY_TOKEN, T3_ACTIVITY_TOKEN_FILE, or the
// GNOME panel's ~/.config/t3mon/config.json.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const url = process.env.T3_ACTIVITY_URL ?? "http://127.0.0.1:3773/api/orchestration/activity";

function readToken() {
  if (process.env.T3_ACTIVITY_TOKEN) return process.env.T3_ACTIVITY_TOKEN.trim();
  const file = process.env.T3_ACTIVITY_TOKEN_FILE;
  if (file && NodeFS.existsSync(file)) return NodeFS.readFileSync(file, "utf8").trim();
  const panel = NodePath.join(NodeOS.homedir(), ".config/t3mon/config.json");
  if (NodeFS.existsSync(panel)) return JSON.parse(NodeFS.readFileSync(panel, "utf8")).token;
  return undefined;
}

// Claude's Bash tool runs every command, foreground or background, under a shell that
// sources its shell snapshot. MCP servers and T3's guard shell do not.
const isToolShell = (process) => process.command.includes("/.claude/shell-snapshots/");

function busyReasons(thread) {
  const reasons = [];
  if (thread.runStatus !== null) reasons.push(`run ${thread.runStatus}`);
  if (thread.waitingOnUser) reasons.push("waiting on you");
  if (thread.backgroundTasks.length > 0)
    reasons.push(`${thread.backgroundTasks.length} background task(s)`);
  if (thread.session?.busy) reasons.push("session busy");
  const tools = thread.processes.filter(isToolShell).length;
  if (tools > 0) reasons.push(`${tools} command shell(s)`);
  // Detached processes (nohup, setsid) left the agent's tree, so they are extra roots;
  // the agent itself is the root that started first.
  const roots = thread.processes
    .filter((process) => process.depth === 0)
    .toSorted((left, right) => left.startTimeMs - right.startTimeMs);
  const detached = roots.slice(1);
  if (detached.length > 0)
    reasons.push(`detached: ${detached.map((process) => process.name).join(", ")}`);
  return reasons;
}

const token = readToken();
if (!token) {
  console.log("no activity token (set T3_ACTIVITY_TOKEN or T3_ACTIVITY_TOKEN_FILE)");
  process.exit(2);
}
let snapshot;
try {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  snapshot = await response.json();
} catch (error) {
  console.log(`activity unavailable: ${error instanceof Error ? error.message : error}`);
  process.exit(2);
}

const busy = snapshot.threads
  .map((thread) => ({ thread, reasons: busyReasons(thread) }))
  .filter(({ reasons }) => reasons.length > 0);
if (busy.length === 0) {
  console.log("idle");
  process.exit(0);
}
console.log(
  busy
    .map(({ thread, reasons }) => `${thread.title || thread.threadId}: ${reasons.join(", ")}`)
    .join("; "),
);
process.exit(1);
