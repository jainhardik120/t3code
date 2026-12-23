import { useAtomValue } from "@effect/atom-react";
import {
  type AgentActivityThreadSample,
  formatActivityBytes,
  formatActivityCpu,
  formatHostUsage,
} from "@t3tools/client-runtime/agent-processes";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { serverEnvironment } from "./server";

const activityKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\u0000${threadId}`;

const threadActivityAtomFamily = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  return Atom.make((get) => {
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.agentActivity({ environmentId, input: {} }))),
    );
    const thread = snapshot?.threads.find((candidate) => candidate.threadId === threadId);
    return thread === undefined || snapshot === null
      ? null
      : { ...thread, readAtMs: DateTime.toEpochMillis(snapshot.readAt) };
  }).pipe(Atom.withLabel(`mobile-agent-activity:${key}`));
});

/** Live process tree and warm-session state for one thread; re-samples every few seconds. */
export function useThreadAgentActivity(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): AgentActivityThreadSample | null {
  return useAtomValue(threadActivityAtomFamily(activityKey(environmentId, threadId)));
}

/** What a thread row shows. Compared by value so rows skip renders on unchanged samples. */
export interface AgentActivitySummary {
  readonly label: string;
  readonly processCount: number;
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
            warm: thread.runStatus === null,
          };
    if (
      previous !== null &&
      next !== null &&
      previous.label === next.label &&
      previous.processCount === next.processCount &&
      previous.warm === next.warm
    ) {
      return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`mobile-agent-activity-summary:${key}`));
});

const EMPTY_SUMMARY_ATOM = Atom.make<AgentActivitySummary | null>(null).pipe(
  Atom.withLabel("mobile-agent-activity-summary:empty"),
);

export function useThreadAgentActivitySummary(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): AgentActivitySummary | null {
  return useAtomValue(
    environmentId === null || threadId === null
      ? EMPTY_SUMMARY_ATOM
      : summaryAtomFamily(activityKey(environmentId, threadId)),
  );
}

const hostUsageAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.agentActivity({ environmentId, input: {} }))),
    );
    return snapshot === null ? null : formatHostUsage(snapshot.host).join("\n");
  }).pipe(Atom.withLabel(`mobile-host-usage:${environmentId}`)),
);

/** Whole-machine CPU and memory of an environment's host; a string so equal samples skip renders. */
export function useEnvironmentHostUsage(environmentId: EnvironmentId): string | null {
  return useAtomValue(hostUsageAtomFamily(environmentId));
}
