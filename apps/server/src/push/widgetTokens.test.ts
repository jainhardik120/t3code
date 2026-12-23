// oxlint-disable t3code/no-mock-soup-in-tests -- The token swap reads and writes only auth sessions; a recording double shows exactly which.
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as widgetTokens from "./widgetTokens.ts";

it.effect("replaces the install's token with a read-only one and leaves other sessions alone", () =>
  Effect.gen(function* () {
    const revoked: string[] = [];
    const granted: unknown[] = [];
    const session = (sessionId: string, subject: string) => ({ sessionId, subject }) as never;
    const layer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      listSessions: () =>
        Effect.succeed([
          session("old-widget", "home-screen-widgets:phone"),
          session("other-phone", "home-screen-widgets:tablet"),
          session("the-app", "one-time-token"),
        ]),
      revokeSession: (id) => Effect.sync(() => revoked.push(id) > 0),
      issueSession: (input) =>
        Effect.sync(() => {
          granted.push(input?.scopes);
          return { token: "new", expiresAt: DateTime.makeUnsafe(0) } as never;
        }),
    });
    const issued = yield* widgetTokens.issue({ deviceId: "phone" }).pipe(Effect.provide(layer));
    assert.strictEqual(issued.token, "new");
    assert.deepStrictEqual(revoked, ["old-widget"]);
    assert.deepStrictEqual(granted, [[AuthOrchestrationReadScope]]);
  }),
);
