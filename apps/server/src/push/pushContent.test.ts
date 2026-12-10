// @effect-diagnostics nodeBuiltinImport:off - the test builds a path under the real home folder.
import * as NodeOS from "node:os";

import { assert, it } from "@effect/vitest";

import { buildPushContent, plainExcerpt, pushStatusLabel } from "./pushContent.ts";

it("names the thread, what happened and the project", () => {
  assert.deepStrictEqual(
    buildPushContent({
      threadTitle: "Fix login",
      projectTitle: "helix",
      status: "Needs your answer",
      detail: `Edit **${NodeOS.homedir()}/app/db.ts**?`,
    }),
    { title: "Fix login", body: "Needs your answer: Edit ~/app/db.ts?\nhelix" },
  );
  assert.deepStrictEqual(
    buildPushContent({
      threadTitle: "Fix login",
      projectTitle: "helix",
      status: "Finished",
      detail: null,
    }),
    { title: "Fix login", body: "Finished\nhelix" },
  );
});

it.each([
  ["## Done\n\n- fixed `a.ts`\n- see [docs](https://x.y)", "Done\n• fixed a.ts\n• see docs"],
  [
    "Added it.\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| - | - |\n\nTests pass.",
    "Added it.\nTests pass.",
  ],
  ["Cut off.\n```ts\nconst a", "Cut off."],
  ["x".repeat(300), `${"x".repeat(239)}…`],
])("flattens markdown into short lines", (markdown, plain) => {
  assert.strictEqual(plainExcerpt(markdown), plain);
});

it("says a plan is ready instead of finished", () => {
  assert.strictEqual(
    pushStatusLabel("completed", { hasActionableProposedPlan: true }),
    "Plan ready to review",
  );
  assert.strictEqual(
    pushStatusLabel("completed", { hasActionableProposedPlan: false }),
    "Finished",
  );
});
