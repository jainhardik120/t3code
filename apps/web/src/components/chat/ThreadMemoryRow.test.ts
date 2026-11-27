import { describe, expect, it } from "vite-plus/test";

import { claudeMemoryFolder } from "./ThreadMemoryRow";

describe("claudeMemoryFolder", () => {
  it.each([
    ["/home/me", "/home/me/code/t3code", "/home/me/.claude/projects/-home-me-code-t3code/memory"],
    ["/home/me", "/home/me/my_app.v2", "/home/me/.claude/projects/-home-me-my-app-v2/memory"],
    ["C:\\Users\\me", "C:\\code\\app", "C:\\Users\\me\\.claude\\projects\\C--code-app\\memory"],
  ])("finds the memory folder in %s for %s", (home, root, expected) => {
    expect(claudeMemoryFolder(home, root)).toBe(expected);
  });
});
