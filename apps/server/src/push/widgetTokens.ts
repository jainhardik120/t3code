import { AuthOrchestrationReadScope, type PushIssueWidgetTokenInput } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

// The app asks for a new one a week before this runs out.
const WIDGET_TOKEN_TTL = Duration.days(30);

/** Issues the install's one widget credential: read-only, replacing any it held before. */
export const issue = Effect.fn("widgetTokens.issue")(function* (input: PushIssueWidgetTokenInput) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const subject = `home-screen-widgets:${input.deviceId}`;
  const held = (yield* auth.listSessions()).filter((session) => session.subject === subject);
  yield* Effect.forEach(held, (session) => auth.revokeSession(session.sessionId), {
    discard: true,
  });
  const issued = yield* auth.issueSession({
    subject,
    label: "Home-screen widgets",
    scopes: [AuthOrchestrationReadScope],
    ttl: WIDGET_TOKEN_TTL,
  });
  return { token: issued.token, expiresAt: DateTime.toUtc(issued.expiresAt) };
});
