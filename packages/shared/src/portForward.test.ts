import { describe, expect, it } from "vite-plus/test";

import {
  forwardedUrlFor,
  isStrayPortForwardHost,
  matchPortForwardHost,
  parsePortForwardTemplate,
  portForwardFrameAncestors,
  portForwardOrigin,
  resolvePortForwardAddress,
} from "./portForward.ts";

describe("port forward templates", () => {
  it("accepts one placeholder in the first label and rejects anything else", () => {
    expect(parsePortForwardTemplate("https://{port}-t3.example.com/")).toEqual({
      protocol: "https:",
      labelPrefix: "",
      hostSuffix: "-t3.example.com",
      portSuffix: "",
    });
    expect(parsePortForwardTemplate("http://p{port}.dev.localhost:3773")?.portSuffix).toBe(":3773");
    for (const invalid of [
      "",
      "https://t3.example.com",
      "https://t3.{port}.example.com",
      "https://{port}-{port}.example.com",
      "https://{port}-t3.example.com/path",
      "ftp://{port}.example.com",
      "https://{port}",
    ]) {
      expect(parsePortForwardTemplate(invalid), invalid).toBeNull();
    }
  });

  it("maps ports to hosts and loopback URLs to forwarded URLs", () => {
    const template = parsePortForwardTemplate("https://{port}-t3.example.com")!;
    expect(portForwardOrigin(template, 3000)).toBe("https://3000-t3.example.com");
    expect(matchPortForwardHost(template, "3000-T3.example.com")).toBe(3000);
    expect(matchPortForwardHost(template, "3000-t3.example.com:443")).toBe(3000);
    expect(matchPortForwardHost(template, "t3.example.com")).toBeNull();
    expect(matchPortForwardHost(template, "99999-t3.example.com")).toBeNull();
    expect(matchPortForwardHost(template, "x3000-t3.example.com")).toBeNull();

    expect(forwardedUrlFor(template, "http://localhost:3000/api?x=1#h")).toBe(
      "https://3000-t3.example.com/api?x=1#h",
    );
    expect(forwardedUrlFor(template, "ws://127.0.0.1:5173/hmr")).toBe(
      "wss://5173-t3.example.com/hmr",
    );
    expect(forwardedUrlFor(template, "http://[::1]/")).toBe("https://80-t3.example.com/");
    expect(forwardedUrlFor(template, "https://example.com/")).toBeNull();
    for (const [input, expected] of [
      ["3000", { port: 3000, path: "/" }],
      ["localhost:5173/a?b=1", { port: 5173, path: "/a?b=1" }],
      [
        "http://127.0.0.1:3000/api/auth/callback?code=x",
        { port: 3000, path: "/api/auth/callback?code=x" },
      ],
      ["https://3000-t3.example.com/x", { port: 3000, path: "/x" }],
      ["https://example.com/", null],
      ["", null],
    ] as const) {
      expect(resolvePortForwardAddress(template, input), input).toEqual(expected);
    }
    const appHosts = new Set(["local-dev.example.com"]);
    for (const [host, stray] of [
      ["random.example.com", true],
      ["foo-t3.example.com", true],
      ["3000-t3.example.com", false],
      ["t3.example.com", false],
      ["local-dev.example.com", false],
      ["localhost:13773", false],
      ["other.dev", false],
      ["example.com", false],
    ] as const) {
      expect(isStrayPortForwardHost(template, host, appHosts), host).toBe(stray);
    }
    expect(portForwardFrameAncestors(template)).toBe("https://example.com https://*.example.com");
  });
});
