// oxlint-disable effecttsgo/node-builtin-import -- Session tokens come from node:crypto.
import * as NodeCrypto from "node:crypto";

import { AuthPreviewOperateScope, type ServerSettings } from "@t3tools/contracts";
import {
  matchPortForwardHost,
  PORT_FORWARD_AUTH_PATH,
  PORT_FORWARD_FRAME_PATH,
  parsePortForwardTemplate,
  type PortForwardTemplate,
} from "@t3tools/shared/portForward";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateMediaRequest } from "../auth/http.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  PORT_FORWARD_SESSION_COOKIE,
  type PortForwardGate,
  type PortForwardHook,
} from "./PortForwardProxy.ts";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export class PortForwardHookService extends Context.Service<
  PortForwardHookService,
  PortForwardHook
>()("t3/portForward/PortForward/PortForwardHookService") {}

export class PortForward extends Context.Service<
  PortForward,
  {
    readonly template: () => PortForwardTemplate | null;
    readonly isForwarded: (port: number) => boolean;
    /** A cookie value that lets one browser use one forwarded port. */
    readonly issueSession: (port: number) => string;
  }
>()("t3/portForward/PortForward") {}

interface Snapshot {
  readonly template: PortForwardTemplate | null;
  readonly ports: ReadonlySet<number>;
}

const snapshotOf = (settings: ServerSettings): Snapshot => ({
  template: parsePortForwardTemplate(settings.portForwardUrlTemplate),
  ports: new Set(settings.forwardedPorts),
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const hook = yield* PortForwardHookService;
  // The proxy checks sessions synchronously on raw Node requests.
  const clock = yield* Clock.Clock;
  let snapshot = yield* settings.getSettings.pipe(
    Effect.map(snapshotOf),
    Effect.orElseSucceed((): Snapshot => ({ template: null, ports: new Set() })),
  );
  yield* settings.streamChanges.pipe(
    Stream.runForEach((next) => Effect.sync(() => (snapshot = snapshotOf(next)))),
    Effect.forkScoped,
  );

  const sessions = new Map<string, { readonly port: number; readonly expiresAt: number }>();
  const env = yield* HostProcess.Environment;
  const gate: PortForwardGate = {
    // Dev serves T3 under the same domain, such as a tunnel to `vp run dev`.
    appHosts: new Set(
      (env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== ""),
    ),
    template: () => snapshot.template,
    isForwarded: (port) => snapshot.ports.has(port),
    hasSession: (token, port) => {
      if (token === undefined) return false;
      const session = sessions.get(token);
      if (session === undefined) return false;
      if (session.expiresAt <= clock.currentTimeMillisUnsafe()) {
        sessions.delete(token);
        return false;
      }
      return session.port === port;
    },
  };
  hook.gate = gate;
  yield* Effect.addFinalizer(() => Effect.sync(() => (hook.gate = null)));

  return PortForward.of({
    template: gate.template,
    isForwarded: gate.isForwarded,
    issueSession: (port) => {
      const now = clock.currentTimeMillisUnsafe();
      for (const [token, session] of sessions) {
        if (session.expiresAt <= now) sessions.delete(token);
      }
      const token = NodeCrypto.randomBytes(32).toString("base64url");
      sessions.set(token, { port, expiresAt: now + SESSION_TTL_MS });
      return token;
    },
  });
});

export const layer = Layer.effect(PortForward, make);

const textResponse = (status: number, text: string) =>
  HttpServerResponse.text(text, { status, headers: { "cache-control": "no-store" } });

const searchParam = (request: HttpServerRequest.HttpServerRequest, name: string) => {
  const url = HttpServerRequest.toURL(request);
  return url._tag === "Some" ? url.value.searchParams.get(name) : null;
};

const parseUrl = (raw: string) => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

/** Trades a T3 media ticket for a cookie on the forwarded origin, then opens the page. */
// Request middleware owns tracing for both routes.
const authHandler = Effect.fnUntraced(function* (portForward: PortForward["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const template = portForward.template();
  const port = template ? matchPortForwardHost(template, request.headers.host) : null;
  if (template === null || port === null) return textResponse(404, "Not Found");
  yield* authenticateMediaRequest(AuthPreviewOperateScope);
  if (!portForward.isForwarded(port)) {
    return textResponse(404, `localhost:${port} is not forwarded.`);
  }
  const requested = searchParam(request, "next");
  const next =
    requested === null
      ? null
      : requested.startsWith("/") && !requested.startsWith("//")
        ? requested
        : "/";
  // Browsers treat *.localhost as secure, so local testing gets the same cookie as HTTPS.
  const secure = template.protocol === "https:" || template.hostSuffix.endsWith(".localhost");
  return yield* HttpServerResponse.setCookie(
    // Without `next`, the caller is signing a page in to this port for its requests.
    next === null
      ? HttpServerResponse.empty({ status: 204, headers: { "cache-control": "no-store" } })
      : HttpServerResponse.redirect(next, {
          status: 302,
          headers: { "cache-control": "no-store" },
        }),
    PORT_FORWARD_SESSION_COOKIE,
    portForward.issueSession(port),
    {
      httpOnly: true,
      secure,
      // The cookie rides in T3's frame; SameSite=None needs Secure.
      sameSite: secure ? "none" : "lax",
      path: "/",
      maxAge: Duration.millis(SESSION_TTL_MS),
    },
  );
});

const escapeAttribute = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * App web views load this page from the T3 origin so the forwarded page is a frame, which is
 * the only way forwarded origins render. It relays the page's location to the app.
 */
const frameHandler = Effect.fnUntraced(function* (portForward: PortForward["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const template = portForward.template();
  const target = parseUrl(searchParam(request, "src") ?? "");
  if (
    template === null ||
    target === null ||
    target.protocol !== template.protocol ||
    matchPortForwardHost(template, target.host) === null
  ) {
    return textResponse(400, "Bad Request");
  }
  return HttpServerResponse.text(
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;background:#fff}</style></head><body><iframe src="${escapeAttribute(target.href)}" allow="clipboard-read; clipboard-write; fullscreen; camera; microphone; geolocation"></iframe><script>addEventListener("message",(e)=>{if(window.ReactNativeWebView&&e.data&&e.data.type==="t3-port:location")window.ReactNativeWebView.postMessage(JSON.stringify(e.data))});</script></body></html>`,
    { contentType: "text/html; charset=utf-8", headers: { "cache-control": "no-store" } },
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const portForward = yield* PortForward;
    yield* router.add("GET", PORT_FORWARD_AUTH_PATH, authHandler(portForward));
    yield* router.add("GET", PORT_FORWARD_FRAME_PATH, frameHandler(portForward));
  }),
);
