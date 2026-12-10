import { describe, expect, it } from "vite-plus/test";

import {
  fileBreadcrumbChildren,
  fileBreadcrumbs,
  hostFileExplorerRoot,
  hostPathWithin,
} from "./filePath";

describe("fileBreadcrumbs", () => {
  it("starts host paths outside the workspace at the filesystem root", () => {
    expect(fileBreadcrumbs("t3code", "/tmp/t3-cleanup/report.md")).toEqual([
      { label: "tmp", path: "/tmp", kind: "directory" },
      { label: "t3-cleanup", path: "/tmp/t3-cleanup", kind: "directory" },
      { label: "report.md", path: "/tmp/t3-cleanup/report.md", kind: "file" },
    ]);
    expect(fileBreadcrumbs("t3code", "C:\\Temp\\report.md")).toEqual([
      { label: "C:", path: "C:\\", kind: "directory" },
      { label: "Temp", path: "C:\\Temp", kind: "directory" },
      { label: "report.md", path: "C:\\Temp\\report.md", kind: "file" },
    ]);
    expect(fileBreadcrumbs("t3code", "\\\\server\\share\\report.md").map((c) => c.path)).toEqual([
      "\\\\server",
      "\\\\server\\share",
      "\\\\server\\share\\report.md",
    ]);
  });
});

describe("fileBreadcrumbChildren", () => {
  const entries = [
    { path: "README.md", kind: "file" as const },
    { path: "src", kind: "directory" as const },
    { path: "src-old", kind: "directory" as const },
    { path: "src/index.ts", kind: "file" as const },
    { path: "src/lib", kind: "directory" as const },
    { path: "src/lib/file10.ts", kind: "file" as const },
    { path: "src/lib/file2.ts", kind: "file" as const },
    { path: "src-old/index.ts", kind: "file" as const },
  ];

  it("honors segment boundaries and sorts folders before files", () => {
    expect(fileBreadcrumbChildren(entries, "src")).toEqual([
      { path: "src/lib", kind: "directory", label: "lib" },
      { path: "src/index.ts", kind: "file", label: "index.ts" },
    ]);
  });
});

describe("hostFileExplorerRoot", () => {
  it.each([
    ["/m/notes/a.md", "/m", "/m", "notes/a.md"],
    ["/m/notes/a.md", "/m/", "/m/", "notes/a.md"],
    ["/other/a.md", "/m", "/other", "a.md"],
    ["/m/a.md", undefined, "/m", "a.md"],
    ["~/.claude/a.md", "~/", "~/", ".claude/a.md"],
    ["C:\\m\\notes\\a.md", "C:\\m", "C:\\m", "notes/a.md"],
  ])("shows %s under its tree root", (path, explorerRoot, root, selected) => {
    expect(hostFileExplorerRoot(path, explorerRoot)).toBe(root);
    expect(hostPathWithin(root, path)).toBe(selected);
  });

  it("rejects a folder that only shares a name prefix", () => {
    expect(hostPathWithin("/m", "/mm/a.md")).toBeNull();
    expect(hostPathWithin("/m/a.md", "/m/a.md")).toBeNull();
  });
});
