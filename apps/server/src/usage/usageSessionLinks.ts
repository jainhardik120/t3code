/**
 * Links transcript sessions to the T3 threads that drove them: each projected
 * provider thread records the CLI's session id as `nativeThreadRef.nativeId`.
 * Sessions started outside T3 Code never resolve and still report usage.
 */
import type { UsageSummary } from "@t3tools/contracts";

export interface ThreadLabel {
  readonly threadId: string;
  readonly threadTitle: string | null;
}

/** Oldest-first rows, so a session forked into two threads links to the newer one. */
export function buildSessionLinks(
  sessions: readonly {
    readonly nativeId: string;
    readonly threadId: string;
    readonly threadTitle: string;
  }[],
): ReadonlyMap<string, ThreadLabel> {
  return new Map(
    sessions.map(({ nativeId, threadId, threadTitle }) => [nativeId, { threadId, threadTitle }]),
  );
}

/** Returns the summary with every resolvable session labelled. */
export function attachSessionLinks(
  summary: UsageSummary,
  links: ReadonlyMap<string, ThreadLabel>,
): UsageSummary {
  if (links.size === 0 || summary.sessions === undefined) return summary;
  return {
    ...summary,
    sessions: summary.sessions.map((session) => {
      const link = links.get(session.sessionId);
      return link === undefined
        ? session
        : { ...session, threadId: link.threadId, threadTitle: link.threadTitle };
    }),
  };
}
