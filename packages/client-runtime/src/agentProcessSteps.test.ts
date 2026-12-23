import type { AgentActivityProcess } from "@t3tools/contracts";
import { parseShellCommand } from "@t3tools/shared/shellCommand";
import { describe, expect, it } from "vite-plus/test";

import { matchProcessesToSteps } from "./agentProcesses.ts";

function proc(pid: number, command: string, ppid = 1): AgentActivityProcess {
  return {
    pid,
    ppid,
    startTimeMs: 0,
    depth: 0,
    name: "",
    command,
    cpuPercent: 0,
    residentBytes: 0,
    runTimeMs: 0,
  };
}

describe("matchProcessesToSteps", () => {
  it("matches through wrappers, inside loops, and by literal arguments", () => {
    const { steps } = parseShellCommand(
      "P=x; timeout 250 adb -s $P install -r /tmp/app.apk 2>&1 | tail -1; for i in 1 2; do grep -q ready /tmp/a.log && break; sleep 1; done; grep -c error /tmp/b.log",
    );
    const adb = proc(1, "timeout 250 adb -s x install -r /tmp/app.apk", 9);
    const sleep = proc(2, "sleep 1");
    const errors = proc(3, "grep -c error /tmp/b.log");
    const node = proc(4, "node server.js");
    const adbChild = proc(5, "adb -s x install -r /tmp/app.apk", 1);
    const matches = matchProcessesToSteps(steps, [adb, sleep, errors, node, adbChild]);
    expect(matches.get(adb)).toBe("0");
    expect(matches.get(sleep)).toBe("1.2");
    expect(matches.get(errors)).toBe("2");
    expect(matches.has(node)).toBe(false);
    // `timeout` and the adb it launched are one run of the step.
    expect(matches.has(adbChild)).toBe(false);
  });

  it("matches node CLIs launched through node and npx retitled by npm", () => {
    const { steps } = parseShellCommand(
      "pnpm -s api:update 2>&1 | tail -1; (cd apps/helix && npx tsc --noEmit 2>&1 | head -5)",
    );
    const pnpm = proc(11, "/opt/node/bin/node /opt/node/bin/pnpm -s api:update");
    const tsx = proc(
      12,
      "node /w/node_modules/.bin/../tsx/dist/cli.mjs ./scripts/api-report.ts",
      11,
    );
    const npx = proc(13, "npm exec tsc --noEmit");
    const tsc = proc(14, "/opt/node/bin/node --max-old-space-size=4096 /w/.bin/tsc --noEmit", 13);
    const matches = matchProcessesToSteps(steps, [pnpm, tsx, npx, tsc]);
    expect(matches.get(pnpm)).toBe("0");
    expect(matches.has(tsx)).toBe(false);
    expect(matches.get(npx)).toBe("1.1");
    expect(matches.has(tsc)).toBe(false);
  });
});
