// oxlint-disable effecttsgo/node-builtin-import -- Proxies raw requests and upgraded sockets before Effect routes them.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeTls from "node:tls";

import {
  forwardedUrlFor,
  isStrayPortForwardHost,
  matchPortForwardHost,
  PORT_FORWARD_AUTH_PATH,
  PORT_FORWARD_PATH_PREFIX,
  portForwardFrameAncestors,
  portForwardOrigin,
  type PortForwardTemplate,
} from "@t3tools/shared/portForward";

export const PORT_FORWARD_SESSION_COOKIE = "__t3_port";
const PORT_FORWARD_CLIENT_PATH = `${PORT_FORWARD_PATH_PREFIX}/client.js`;

export interface PortForwardGate {
  readonly template: () => PortForwardTemplate | null;
  readonly isForwarded: (port: number) => boolean;
  readonly hasSession: (token: string | undefined, port: number) => boolean;
  /** T3's own names under the forwarding domain besides the one the pattern implies. */
  readonly appHosts: ReadonlySet<string>;
}

/** Filled once settings and sessions exist; the HTTP server is created before them. */
export interface PortForwardHook {
  gate: PortForwardGate | null;
}

const EMBEDDED_DESTINATIONS = new Set(["iframe", "frame"]);
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
// Cloudflare and other fronts add these; a dev server should see a plain localhost request.
const FRONT_HEADER = /^(?:x-forwarded-|cf-|x-real-ip$|forwarded$|cdn-loop$|true-client-ip$)/;
const LOOPBACK_IN_TEXT =
  /(?:(https?|wss?):)?\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})/gi;
// Longer than any loopback origin, so a match that starts before it is complete.
const REWRITE_TAIL = 48;

export function installPortForwardProxy(server: NodeHttp.Server, hook: PortForwardHook): void {
  const emit = server.emit.bind(server);
  server.emit = ((event: string, ...args: Array<unknown>) => {
    const gate = hook.gate;
    const template = gate?.template() ?? null;
    if (gate && template && (event === "request" || event === "upgrade")) {
      const request = args[0] as NodeHttp.IncomingMessage;
      if (isStrayPortForwardHost(template, request.headers.host, gate.appHosts)) {
        if (event === "request") {
          const response = args[1] as NodeHttp.ServerResponse;
          response.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
        } else {
          (args[1] as NodeStream.Duplex).end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        }
        return true;
      }
      const port = matchPortForwardHost(template, request.headers.host);
      // Sign-in runs in Effect, which owns T3's credentials.
      if (port !== null && pathOf(request.url) !== PORT_FORWARD_AUTH_PATH) {
        if (event === "request") {
          handleRequest(gate, template, port, request, args[1] as NodeHttp.ServerResponse);
        } else {
          handleUpgrade(gate, template, port, request, args[1] as NodeStream.Duplex, args[2]);
        }
        return true;
      }
    }
    return emit(event, ...args);
  }) as typeof server.emit;
}

const pathOf = (url: string | undefined) => (url ?? "/").split("?", 1)[0];

const sessionCookie = (header: string | undefined) =>
  header
    ? new RegExp(`(?:^|;\\s*)${PORT_FORWARD_SESSION_COOKIE}=([^;]+)`).exec(header)?.[1]
    : undefined;

type Refusal = { readonly status: number; readonly message: string } | null;

function refusal(
  gate: PortForwardGate,
  port: number,
  request: NodeHttp.IncomingMessage,
  upgrade: boolean,
): Refusal {
  if (!gate.isForwarded(port)) {
    return { status: 404, message: `localhost:${port} is not forwarded. Forward it in T3 Code.` };
  }
  // Browsers set Sec-Fetch-* themselves, so a page cannot claim to be embedded.
  const navigation = request.headers["sec-fetch-mode"] === "navigate";
  const destination = request.headers["sec-fetch-dest"];
  if (!upgrade && navigation && !EMBEDDED_DESTINATIONS.has(String(destination))) {
    return { status: 403, message: `Open localhost:${port} from T3 Code.` };
  }
  if (!gate.hasSession(sessionCookie(request.headers.cookie), port)) {
    return { status: 401, message: `Open localhost:${port} from T3 Code to sign in.` };
  }
  return null;
}

function forwardedPortOf(template: PortForwardTemplate, origin: string): number | null {
  try {
    const url = new URL(origin);
    return url.protocol === template.protocol ? matchPortForwardHost(template, url.host) : null;
  } catch {
    return null;
  }
}

const TLS_PROBE_TTL_MS = 30_000;
const tlsProbes = new Map<number, { readonly tls: boolean }>();

/** Dev servers such as Portainer serve HTTPS with their own certificate; plain ones reject a TLS hello. */
function upstreamUsesTls(port: number): Promise<boolean> {
  const known = tlsProbes.get(port);
  if (known) return Promise.resolve(known.tls);
  return new Promise((resolve) => {
    const socket = NodeTls.connect({ host: "localhost", port, rejectUnauthorized: false });
    let done = false;
    const finish = (tls: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      tlsProbes.set(port, { tls });
      // A port can switch servers, so the answer expires; this runs outside Effect.
      // oxlint-disable-next-line effecttsgo/global-timers -- This runs outside Effect.
      setTimeout(() => tlsProbes.delete(port), TLS_PROBE_TTL_MS).unref();
      resolve(tls);
    };
    socket.setTimeout(1500, () => finish(false));
    socket.once("secureConnect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

const loopbackOrigin = (port: number) =>
  `${tlsProbes.get(port)?.tls ? "https" : "http"}://localhost:${port}`;

/** Maps a forwarded origin back to the localhost origin the dev server expects. */
function toLoopback(template: PortForwardTemplate, value: string): string {
  const origin = /^[a-z]+:\/\/[^/]+/i.exec(value)?.[0];
  if (!origin) return value;
  const port = forwardedPortOf(template, origin);
  return port === null ? value : `${loopbackOrigin(port)}${value.slice(origin.length)}`;
}

function rewriteRequestHeaders(
  template: PortForwardTemplate,
  port: number,
  headers: NodeHttp.IncomingHttpHeaders,
  options: { readonly upgrade: boolean },
): NodeHttp.OutgoingHttpHeaders {
  const next: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || FRONT_HEADER.test(name)) continue;
    if (!options.upgrade && HOP_BY_HOP.includes(name)) continue;
    next[name] = value;
  }
  next.host = `localhost:${port}`;
  if (typeof headers.origin === "string") next.origin = toLoopback(template, headers.origin);
  if (typeof headers.referer === "string") next.referer = toLoopback(template, headers.referer);
  const cookie = headers.cookie
    ?.split(/;\s*/)
    .filter((part) => !part.startsWith(`${PORT_FORWARD_SESSION_COOKIE}=`))
    .join("; ");
  if (cookie) next.cookie = cookie;
  else delete next.cookie;
  // Pages get T3's script, which needs a body it can read.
  if (!options.upgrade && String(headers.accept ?? "").includes("text/html")) {
    next["accept-encoding"] = "identity";
  }
  return next;
}

const stripFrameAncestors = (policy: string) =>
  policy
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "" && !/^frame-ancestors\b/i.test(directive))
    .join("; ");

function rewriteResponseHeaders(
  template: PortForwardTemplate,
  headers: NodeHttp.IncomingHttpHeaders,
): NodeHttp.OutgoingHttpHeaders {
  const next: NodeHttp.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.includes(name) || name === "x-frame-options") continue;
    next[name] = value;
  }
  const mapUrl = (value: string) => forwardedUrlFor(template, value) ?? value;
  if (typeof headers.location === "string") next.location = mapUrl(headers.location);
  const allowOrigin = headers["access-control-allow-origin"];
  // An origin has no path, and browsers compare it exactly.
  if (typeof allowOrigin === "string") {
    next["access-control-allow-origin"] = mapUrl(allowOrigin).replace(/(\/\/[^/]+)\/$/, "$1");
  }
  if (headers["set-cookie"]) {
    next["set-cookie"] = headers["set-cookie"].map((cookie) =>
      cookie.replace(/;\s*domain=(?:localhost|127\.0\.0\.1|\[?::1\]?)(?=;|$)/gi, ""),
    );
  }
  const policies = [headers["content-security-policy"]]
    .flat()
    .filter((policy): policy is string => typeof policy === "string")
    .map(stripFrameAncestors)
    .filter((policy) => policy !== "");
  // A comma joins separate policies, and every policy must allow the frame.
  next["content-security-policy"] = [
    ...policies,
    `frame-ancestors ${portForwardFrameAncestors(template)}`,
  ].join(", ");
  return next;
}

/** Adds T3's script to a page and points loopback URLs in it at forwarded origins. */
function makeHtmlRewriter(template: PortForwardTemplate): NodeStream.Transform {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let pending = "";
  let injected = false;
  const script = `<script src="${PORT_FORWARD_CLIENT_PATH}"></script>`;
  const rewrite = (text: string, final: boolean) => {
    if (!injected) {
      const head = /<head\b[^>]*>/i.exec(text) ?? /<html\b[^>]*>/i.exec(text);
      if (head) {
        const at = head.index + head[0].length;
        text = `${text.slice(0, at)}${script}${text.slice(at)}`;
        injected = true;
      } else if (final || text.length > 16_384) {
        const doctype = /^\s*<!doctype[^>]*>/i.exec(text);
        const at = doctype ? doctype[0].length : 0;
        text = `${text.slice(0, at)}${script}${text.slice(at)}`;
        injected = true;
      } else {
        return { out: "", rest: text };
      }
    }
    const safeEnd = final ? text.length : Math.max(0, text.length - REWRITE_TAIL);
    let out = "";
    let last = 0;
    for (const match of text.matchAll(LOOPBACK_IN_TEXT)) {
      if (match.index >= safeEnd) break;
      const scheme = match[1]?.toLowerCase();
      const origin = new URL(portForwardOrigin(template, Number(match[2])));
      const prefix =
        scheme === undefined
          ? ""
          : scheme.startsWith("ws")
            ? template.protocol === "https:"
              ? "wss:"
              : "ws:"
            : template.protocol;
      out += `${text.slice(last, match.index)}${prefix}//${origin.host}`;
      last = match.index + match[0].length;
    }
    const end = Math.max(last, safeEnd);
    return { out: out + text.slice(last, end), rest: text.slice(end) };
  };
  return new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const { out, rest } = rewrite(pending + decoder.write(chunk), false);
      pending = rest;
      callback(null, out);
    },
    flush(callback) {
      const { out } = rewrite(pending + decoder.end(), true);
      callback(null, out);
    },
  });
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

function sendPage(response: NodeHttp.ServerResponse, status: number, message: string) {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>T3 Code</title><body style="font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#666"><p>${escapeHtml(message)}</p></body>`,
  );
}

function handleRequest(
  gate: PortForwardGate,
  template: PortForwardTemplate,
  port: number,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) {
  response.on("error", () => undefined);
  if (pathOf(request.url) === PORT_FORWARD_CLIENT_PATH) {
    response.writeHead(200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    });
    return void response.end(portForwardClientScript(template));
  }
  const refused = refusal(gate, port, request, false);
  if (refused) return sendPage(response, refused.status, refused.message);
  void upstreamUsesTls(port).then((tls) => proxyRequest(template, port, tls, request, response));
}

function proxyRequest(
  template: PortForwardTemplate,
  port: number,
  tls: boolean,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) {
  const upstream = (tls ? NodeHttps : NodeHttp).request(
    {
      host: "localhost",
      port,
      method: request.method,
      path: request.url,
      headers: rewriteRequestHeaders(template, port, request.headers, { upgrade: false }),
      rejectUnauthorized: false,
    },
    (upstreamResponse) => {
      const headers = rewriteResponseHeaders(template, upstreamResponse.headers);
      const html =
        request.method !== "HEAD" &&
        /^text\/html\b/i.test(String(upstreamResponse.headers["content-type"] ?? "")) &&
        upstreamResponse.headers["content-encoding"] === undefined;
      if (html) delete headers["content-length"];
      response.writeHead(upstreamResponse.statusCode ?? 502, headers);
      const body = html ? upstreamResponse.pipe(makeHtmlRewriter(template)) : upstreamResponse;
      body.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
    },
  );
  upstream.on("error", () =>
    sendPage(response, 502, `Nothing answered on localhost:${port}. Is the server running?`),
  );
  request.pipe(upstream);
  response.on("close", () => upstream.destroy());
}

function handleUpgrade(
  gate: PortForwardGate,
  template: PortForwardTemplate,
  port: number,
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: unknown,
) {
  socket.on("error", () => undefined);
  const refused = refusal(gate, port, request, true);
  if (refused) {
    return void socket.end(
      `HTTP/1.1 ${refused.status} ${NodeHttp.STATUS_CODES[refused.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
  void upstreamUsesTls(port).then((tls) => pipeUpgrade(template, port, tls, request, socket, head));
}

function pipeUpgrade(
  template: PortForwardTemplate,
  port: number,
  tls: boolean,
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: unknown,
) {
  const headers = rewriteRequestHeaders(template, port, request.headers, { upgrade: true });
  const upstream = tls
    ? NodeTls.connect({ host: "localhost", port, rejectUnauthorized: false })
    : NodeNet.connect({ host: "localhost", port });
  upstream.on("error", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on(tls ? "secureConnect" : "connect", () => {
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) {
      for (const item of [value].flat()) {
        if (item !== undefined) lines.push(`${name}: ${String(item)}`);
      }
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (Buffer.isBuffer(head) && head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
}

/**
 * Runs before the page's own scripts. A forwarded page still calls itself `localhost`, so this
 * points its requests, sockets, and navigations to forwarded origins, keeps forwarded pages in
 * their frame, and tells T3 which page is showing.
 */
function portForwardClientScript(template: PortForwardTemplate): string {
  return `(() => {
  const T = ${JSON.stringify(template)};
  const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);
  const forwardedPort = (host) => {
    const name = host.toLowerCase().replace(/:\\d+$/, "");
    if (!name.startsWith(T.labelPrefix) || !name.endsWith(T.hostSuffix)) return null;
    const digits = name.slice(T.labelPrefix.length, name.length - T.hostSuffix.length);
    return /^\\d{1,5}$/.test(digits) ? digits : null;
  };
  const map = (raw) => {
    let url;
    try { url = new URL(String(raw), location.href); } catch { return raw; }
    if (!LOOPBACK.has(url.hostname)) return raw;
    const ws = url.protocol === "ws:" || url.protocol === "wss:";
    const secure = url.protocol === "https:" || url.protocol === "wss:";
    if (!ws && url.protocol !== "http:" && url.protocol !== "https:") return raw;
    const port = url.port || (secure ? "443" : "80");
    const scheme = ws ? (T.protocol === "https:" ? "wss:" : "ws:") : T.protocol;
    return scheme + "//" + T.labelPrefix + port + T.hostSuffix + T.portSuffix + url.pathname + url.search + url.hash;
  };
  const isForwarded = (raw) => {
    try { return forwardedPort(new URL(String(raw), location.href).host) !== null; } catch { return false; }
  };
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    if (input instanceof Request) {
      const next = map(input.url);
      if (next !== input.url) input = new Request(next, input);
    } else {
      input = map(input);
    }
    return nativeFetch.call(this, input, init);
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return open.call(this, method, map(url), ...rest);
  };
  for (const name of ["WebSocket", "EventSource"]) {
    const Native = window[name];
    if (!Native) continue;
    window[name] = new Proxy(Native, {
      construct(target, args, newTarget) {
        if (args.length > 0) args[0] = map(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
  }
  const nativeOpen = window.open;
  window.open = function (url, ...rest) {
    if (url === undefined || url === "") return nativeOpen.call(this, url, ...rest);
    const next = map(url);
    // Forwarded pages only load inside T3, so they replace this page instead of opening a tab.
    if (isForwarded(next)) {
      location.assign(next);
      return null;
    }
    return nativeOpen.call(this, next, ...rest);
  };
  if (window.navigation) {
    window.navigation.addEventListener("navigate", (event) => {
      const next = map(event.destination.url);
      if (next === event.destination.url || !event.cancelable) return;
      event.preventDefault();
      location.assign(next);
    });
  }
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || event.defaultPrevented) return;
    const next = map(link.href);
    if (next !== link.href) link.href = next;
    const newTab = link.target === "_blank" || event.metaKey || event.ctrlKey || event.shiftKey;
    if (newTab && isForwarded(link.href)) {
      event.preventDefault();
      location.assign(link.href);
    }
  }, true);
  const report = () => {
    if (window.parent === window) return;
    const port = forwardedPort(location.host);
    window.parent.postMessage({
      type: "t3-port:location",
      url: "http://localhost:" + port + location.pathname + location.search + location.hash,
      title: document.title,
    }, "*");
  };
  report();
  addEventListener("load", report);
  addEventListener("popstate", report);
  addEventListener("hashchange", report);
  if (window.navigation) window.navigation.addEventListener("navigatesuccess", report);
})();
`;
}
