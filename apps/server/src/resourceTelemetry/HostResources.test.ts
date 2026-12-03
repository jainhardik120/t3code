import { describe, expect, it } from "vite-plus/test";

import { parseMeminfo } from "./HostResources.ts";

describe("parseMeminfo", () => {
  it("reads available memory and swap in bytes", () => {
    const meminfo = [
      "MemTotal:       15204352 kB",
      "MemFree:         1153024 kB",
      "MemAvailable:    4614144 kB",
      "SwapTotal:      12582908 kB",
      "SwapFree:        7340028 kB",
    ].join("\n");
    expect(parseMeminfo(meminfo)).toEqual({
      availableMemoryBytes: 4614144 * 1024,
      swap: { swapTotalBytes: 12582908 * 1024, swapFreeBytes: 7340028 * 1024 },
    });
    expect(parseMeminfo("MemTotal: 1 kB")).toEqual({ availableMemoryBytes: null, swap: null });
  });
});
