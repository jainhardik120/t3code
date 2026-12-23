// Exercises the raw Node proxy against a real upstream, the way a dev server sees it.
// oxlint-disable effecttsgo/node-builtin-import -- The test drives real HTTP and TCP servers.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parsePortForwardTemplate } from "@t3tools/shared/portForward";

import {
  installPortForwardProxy,
  PORT_FORWARD_SESSION_COOKIE,
  type PortForwardHook,
} from "./PortForwardProxy.ts";

const template = parsePortForwardTemplate("https://{port}-t3.example.com")!;
const SESSION = "valid-session";
const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function listen(server: NodeHttp.Server): Promise<number> {
  const sockets = new Set<NodeNet.Socket>();
  server.on("connection", (socket) => sockets.add(socket));
  closers.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });
}

interface Seen {
  headers: NodeHttp.IncomingHttpHeaders;
}

async function setup(input: { readonly forwarded: boolean }) {
  const seen: Seen = { headers: {} };
  const upstream = NodeHttp.createServer((request, response) => {
    seen.headers = request.headers;
    if (request.url === "/redirect") {
      response.writeHead(302, {
        location: "http://localhost:4000/next",
        "access-control-allow-origin": "http://localhost:4000",
        "set-cookie": "sid=1; Domain=localhost; Path=/",
      });
      return void response.end();
    }
    response.writeHead(200, {
      "content-type": "text/html",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; frame-ancestors 'self'",
    });
    response.end(
      '<!doctype html><html><head><title>x</title></head><body><img src="http://localhost:4000/a.png"></body></html>',
    );
  });
  upstream.on("upgrade", (request, socket) => {
    seen.headers = request.headers;
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello",
    );
  });
  const upstreamPort = await listen(upstream);

  const hook: PortForwardHook = {
    gate: {
      template: () => template,
      isForwarded: (port) => input.forwarded && port === upstreamPort,
      hasSession: (token, port) => token === SESSION && port === upstreamPort,
      appHosts: new Set(),
    },
  };
  const front = NodeHttp.createServer((_request, response) => response.end("t3 app"));
  // T3's own WebSocket routes listen for upgrades, so Node emits them as upgrades.
  front.on("upgrade", (_request, socket: NodeNet.Socket) => socket.destroy());
  installPortForwardProxy(front, hook);
  const frontPort = await listen(front);
  return { seen, upstreamPort, frontPort };
}

function get(
  frontPort: number,
  headers: NodeHttp.OutgoingHttpHeaders,
  path = "/",
): Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.get({ host: "127.0.0.1", port: frontPort, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    request.on("error", reject);
  });
}

const embedded = (port: number) => ({
  host: `${port}-t3.example.com`,
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "iframe",
  accept: "text/html",
  cookie: `${PORT_FORWARD_SESSION_COOKIE}=${SESSION}; app=1`,
});

describe("port forward proxy", () => {
  it("only serves forwarded ports, inside a frame, with a session", async () => {
    const { upstreamPort, frontPort } = await setup({ forwarded: true });
    const unforwarded = await setup({ forwarded: false });

    expect((await get(frontPort, { host: "t3.example.com" })).body).toBe("t3 app");
    expect((await get(unforwarded.frontPort, embedded(unforwarded.upstreamPort))).status).toBe(404);
    expect(
      (await get(frontPort, { ...embedded(upstreamPort), "sec-fetch-dest": "document" })).status,
    ).toBe(403);
    expect((await get(frontPort, { ...embedded(upstreamPort), cookie: "app=1" })).status).toBe(401);
    expect((await get(frontPort, embedded(upstreamPort))).status).toBe(200);
  });

  it("presents requests as localhost and points responses back at forwarded origins", async () => {
    const { seen, upstreamPort, frontPort } = await setup({ forwarded: true });
    const page = await get(frontPort, {
      ...embedded(upstreamPort),
      origin: `https://${upstreamPort}-t3.example.com`,
      referer: `https://${upstreamPort}-t3.example.com/from`,
      "x-forwarded-proto": "https",
      "cf-ray": "1",
    });

    expect(seen.headers.host).toBe(`localhost:${upstreamPort}`);
    expect(seen.headers.origin).toBe(`http://localhost:${upstreamPort}`);
    expect(seen.headers.referer).toBe(`http://localhost:${upstreamPort}/from`);
    expect(seen.headers.cookie).toBe("app=1");
    expect(seen.headers["x-forwarded-proto"]).toBeUndefined();
    expect(seen.headers["cf-ray"]).toBeUndefined();

    expect(page.headers["x-frame-options"]).toBeUndefined();
    expect(page.headers["content-security-policy"]).toBe(
      "default-src 'self', frame-ancestors https://example.com https://*.example.com",
    );
    expect(page.body).toBe(
      '<!doctype html><html><head><script src="/__t3-port/client.js"></script><title>x</title></head><body><img src="https://4000-t3.example.com/a.png"></body></html>',
    );

    const redirect = await get(frontPort, embedded(upstreamPort), "/redirect");
    expect(redirect.headers.location).toBe("https://4000-t3.example.com/next");
    expect(redirect.headers["access-control-allow-origin"]).toBe("https://4000-t3.example.com");
    expect(redirect.headers["set-cookie"]).toEqual(["sid=1; Path=/"]);
  });

  it("pipes WebSocket upgrades with the same checks", async () => {
    const { seen, upstreamPort, frontPort } = await setup({ forwarded: true });
    const upgrade = (cookie: string) =>
      new Promise<string>((resolve) => {
        const socket = NodeNet.connect(frontPort, "127.0.0.1", () => {
          socket.write(
            `GET /hmr HTTP/1.1\r\nHost: ${upstreamPort}-t3.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: https://${upstreamPort}-t3.example.com\r\nCookie: ${cookie}\r\n\r\n`,
          );
        });
        let data = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => (data += chunk));
        socket.on("close", () => resolve(data));
        closers.push(() => socket.destroy());
      });

    expect(await upgrade("none=1")).toMatch(/^HTTP\/1\.1 401/);
    const accepted = await upgrade(`${PORT_FORWARD_SESSION_COOKIE}=${SESSION}`);
    expect(accepted).toMatch(/^HTTP\/1\.1 101[\s\S]*hello$/);
    expect(seen.headers.host).toBe(`localhost:${upstreamPort}`);
    expect(seen.headers.origin).toBe(`http://localhost:${upstreamPort}`);
    expect(seen.headers.upgrade).toBe("websocket");
  });
});
