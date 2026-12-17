import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  type AgentActivityThreadSample,
  formatActivityBytes,
  formatActivityCpu,
  formatHostUsage,
} from "@t3tools/client-runtime/agent-processes";

import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

const EMPTY_THREAD_ATOM = Atom.make<AgentActivityThreadSample | null>(null).pipe(
  Atom.withLabel("web-agent-activity:empty"),
);
const EMPTY_SUMMARY_ATOM = Atom.make<AgentActivitySummary | null>(null).pipe(
  Atom.withLabel("web-agent-activity-summary:empty"),
);

const activityKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

function parseActivityKey(key: string) {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  return { environmentId, threadId };
}

const threadActivityAtomFamily = Atom.family((key: string) => {
  const { environmentId, threadId } = parseActivityKey(key);
  return Atom.make((get) => {
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.agentActivity({ environmentId, input: {} }))),
    );
    const thread = snapshot?.threads.find((candidate) => candidate.threadId === threadId);
    // The sample time lets views show "releases in" without reading the clock during render.
    return thread === undefined || snapshot === null
      ? null
      : { ...thread, readAtMs: DateTime.toEpochMillis(snapshot.readAt) };
  }).pipe(Atom.withLabel(`web-agent-activity:${key}`));
});

/** What a sidebar row shows. Compared by value so rows skip renders on unchanged ticks. */
export interface AgentActivitySummary {
  readonly label: string;
  readonly processCount: number;
  /** No turn is running. */
  readonly idle: boolean;
  /** Idle, with the provider session still held; false when only a terminal is left. */
  readonly warm: boolean;
}

const summaryAtomFamily = Atom.family((key: string) => {
  let previous: AgentActivitySummary | null = null;
  return Atom.make((get) => {
    const thread = get(threadActivityAtomFamily(key));
    const next =
      thread === null || thread.usage.processCount === 0
        ? null
        : {
            label: `${formatActivityBytes(thread.usage.residentBytes)} · ${formatActivityCpu(thread.usage.cpuPercent)}`,
            processCount: thread.usage.processCount,
            idle: thread.runStatus === null,
            warm: thread.runStatus === null && thread.session !== null,
          };
    if (
      previous !== null &&
      next !== null &&
      previous.label === next.label &&
      previous.processCount === next.processCount &&
      previous.idle === next.idle &&
      previous.warm === next.warm
    ) {
      return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-agent-activity-summary:${key}`));
});

/** Live process tree and warm-session state for one thread; re-samples every few seconds. */
export function useThreadAgentActivity(environmentId: EnvironmentId, threadId: ThreadId) {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return useAtomValue(
    canRead ? threadActivityAtomFamily(activityKey(environmentId, threadId)) : EMPTY_THREAD_ATOM,
  );
}

export function useThreadAgentActivitySummary(environmentId: EnvironmentId, threadId: ThreadId) {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return useAtomValue(
    canRead ? summaryAtomFamily(activityKey(environmentId, threadId)) : EMPTY_SUMMARY_ATOM,
  );
}

const EMPTY_HOST_USAGE_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("web-host-usage:empty"),
);

const hostUsageAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.agentActivity({ environmentId, input: {} }))),
    );
    return snapshot === null ? null : formatHostUsage(snapshot.host).join("\n");
  }).pipe(Atom.withLabel(`web-host-usage:${environmentId}`)),
);

/** Whole-machine CPU and memory of an environment's host; a string so equal samples skip renders. */
export function useEnvironmentHostUsage(environmentId: EnvironmentId | null): string | null {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return useAtomValue(
    canRead && environmentId !== null ? hostUsageAtomFamily(environmentId) : EMPTY_HOST_USAGE_ATOM,
  );
}
