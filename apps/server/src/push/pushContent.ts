// @effect-diagnostics nodeBuiltinImport:off - the home path is only shortened for display.
import * as NodeOS from "node:os";

import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import type { AgentAwarenessPhase } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const DETAIL_MAX_LENGTH = 240;

const PLAIN_TEXT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Code blocks and tables do not survive a notification's proportional, wrapped text.
  [/^\s*(```|~~~)[\s\S]*?(?:^\s*\1\s*$|$(?![\s\S]))/gm, ""],
  [/^\s*\|.*$/gm, ""],
  [/!?\[([^\]]*)\]\([^)]*\)/g, "$1"],
  [/^\s{0,3}(?:#{1,6}\s+|>\s?)/gm, ""],
  [/^\s*[-*+]\s+/gm, "• "],
  [/(\*\*|__|`)(.+?)\1/g, "$2"],
  [/[^\S\n]+/g, " "],
  [/\s*\n\s*/g, "\n"],
];

/** Markdown as short plain lines; notifications render neither markup nor long text. */
export function plainExcerpt(text: string, maxLength = DETAIL_MAX_LENGTH): string {
  const plain = PLAIN_TEXT_RULES.reduce(
    (value, [pattern, replacement]) => value.replace(pattern, replacement),
    text,
  ).trim();
  const characters = Array.from(plain);
  return characters.length <= maxLength
    ? plain
    : `${characters
        .slice(0, maxLength - 1)
        .join("")
        .trimEnd()}…`;
}

export function pushStatusLabel(
  phase: AgentAwarenessPhase,
  thread: Pick<OrchestrationV2ThreadShell, "hasActionableProposedPlan">,
): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Needs your approval";
    case "waiting_for_input":
      return "Needs your answer";
    case "completed":
      return thread.hasActionableProposedPlan ? "Plan ready to review" : "Finished";
    case "failed":
      return "Failed";
    default:
      return "Working";
  }
}

/** The thread names the alert; the body says what happened, then which project it was in. */
export function buildPushContent(input: {
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly status: string;
  readonly detail: string | null;
}): { readonly title: string; readonly body: string } {
  const detail =
    input.detail === null ? "" : plainExcerpt(input.detail.replaceAll(NodeOS.homedir(), "~"));
  return {
    title: input.threadTitle,
    body: `${detail === "" ? input.status : `${input.status}: ${detail}`}\n${input.projectTitle}`,
  };
}

const AlertItem = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.optional(Schema.String),
    questions: Schema.optional(Schema.Array(Schema.Struct({ question: Schema.String }))),
    prompt: Schema.optional(Schema.String),
    label: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
);
const decodeAlertItem = Schema.decodeUnknownOption(AlertItem);

/** The question, command, reply or error behind an alert, or null when none is recorded. */
export const readPushDetail = Effect.fn("pushContent.readPushDetail")(function* (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "lastError" | "pendingBackgroundTasks" | "pendingRuntimeRequest"
  >,
  phase: AgentAwarenessPhase,
) {
  if (phase === "failed") return thread.lastError ?? null;
  const sql = yield* SqlClient.SqlClient;
  const request = thread.pendingRuntimeRequest;
  if (phase === "completed") {
    const rows = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${thread.id satisfies ThreadId} AND type = 'assistant_message'
      ORDER BY ordinal DESC LIMIT 1
    `;
    return Option.getOrNull(decodeAlertItem(rows[0]?.payload))?.text ?? null;
  }
  if (request === null) {
    const task = (thread.pendingBackgroundTasks ?? []).find(
      (candidate) => candidate.needsUserAction === true,
    );
    return task?.description ?? null;
  }
  const rows = yield* sql<{ readonly payload: string }>`
    SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${thread.id satisfies ThreadId}
      AND type IN ('approval_request', 'user_input_request', 'secret_request', 'link_request')
    ORDER BY ordinal DESC LIMIT 1
  `;
  const item = Option.getOrNull(decodeAlertItem(rows[0]?.payload));
  if (item === null) return null;
  const questions = item.questions ?? [];
  if (questions.length > 0) {
    const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : "";
    return `${questions[0]!.question}${more}`;
  }
  return item.prompt ?? item.label ?? item.reason ?? null;
});
