import { assert, it } from "@effect/vitest";

import { buildPushContent, plainExcerpt, pushStatusLabel } from "./pushContent.ts";

it("names the thread, what happened and the project", () => {
  assert.deepStrictEqual(
    buildPushContent({
      threadTitle: "Fix login",
      projectTitle: "helix",
      status: "Needs your answer",
      detail: "Which **database** should I use?",
    }),
    { title: "Fix login", body: "Needs your answer: Which database should I use?\nhelix" },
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
  ["## Done\n\n- fixed `a.ts`\n- see [docs](https://x.y)", "Done fixed a.ts see docs"],
  ["```ts\nconst a = 1\n```", "const a = 1"],
  ["x".repeat(300), `${"x".repeat(239)}…`],
])("flattens markdown into a short line", (markdown, plain) => {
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
