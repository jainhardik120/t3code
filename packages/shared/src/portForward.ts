import { isLoopbackHost } from "./preview.ts";

/**
 * Port forwarding serves each forwarded port at its own origin, built from a template such as
 * `https://{port}-t3.example.com`. The port stays inside the first DNS label so one wildcard
 * certificate and DNS record cover every port.
 */
const PORT_FORWARD_PLACEHOLDER = "{port}";
/** Paths the T3 server keeps for itself on forwarded origins. */
export const PORT_FORWARD_PATH_PREFIX = "/__t3-port";
export const PORT_FORWARD_AUTH_PATH = `${PORT_FORWARD_PATH_PREFIX}/auth`;
/** Served on the T3 origin: a page that only embeds a forwarded origin, for app web views. */
export const PORT_FORWARD_FRAME_PATH = `${PORT_FORWARD_PATH_PREFIX}/frame`;

export interface PortForwardTemplate {
  readonly protocol: "http:" | "https:";
  readonly labelPrefix: string;
  readonly hostSuffix: string;
  /** `:3773` when the template names a port, otherwise empty. */
  readonly portSuffix: string;
}

const LABEL_PREFIX = /^[a-z0-9-]*$/;
const HOST_SUFFIX = /^[a-z0-9-]*(\.[a-z0-9-]+)+$/;

export function parsePortForwardTemplate(raw: string): PortForwardTemplate | null {
  const match = /^(https?):\/\/([^/?#@]+)\/?$/i.exec(raw.trim());
  if (!match) return null;
  const authority = match[2]!.toLowerCase();
  const portMatch = /:(\d{1,5})$/.exec(authority);
  const host = portMatch ? authority.slice(0, -portMatch[0].length) : authority;
  const at = host.indexOf(PORT_FORWARD_PLACEHOLDER);
  if (at < 0 || host.includes(PORT_FORWARD_PLACEHOLDER, at + 1)) return null;
  const labelPrefix = host.slice(0, at);
  const hostSuffix = host.slice(at + PORT_FORWARD_PLACEHOLDER.length);
  if (!LABEL_PREFIX.test(labelPrefix) || !HOST_SUFFIX.test(hostSuffix)) return null;
  return {
    protocol: match[1]!.toLowerCase() === "https" ? "https:" : "http:",
    labelPrefix,
    hostSuffix,
    portSuffix: portMatch ? `:${portMatch[1]}` : "",
  };
}

export function portForwardOrigin(template: PortForwardTemplate, port: number): string {
  return `${template.protocol}//${template.labelPrefix}${port}${template.hostSuffix}${template.portSuffix}`;
}

/** The forwarded port a request's Host header names, or null when it is not a forwarded origin. */
export function matchPortForwardHost(
  template: PortForwardTemplate,
  hostHeader: string | undefined,
): number | null {
  if (!hostHeader) return null;
  const hostname = hostHeader.toLowerCase().replace(/:\d+$/, "");
  if (!hostname.startsWith(template.labelPrefix) || !hostname.endsWith(template.hostSuffix)) {
    return null;
  }
  const digits = hostname.slice(
    template.labelPrefix.length,
    hostname.length - template.hostSuffix.length,
  );
  if (!/^\d{1,5}$/.test(digits)) return null;
  const port = Number(digits);
  return port > 0 && port < 65536 ? port : null;
}

/** Rewrites a loopback URL to its forwarded origin; other URLs return null. */
export function forwardedUrlFor(template: PortForwardTemplate, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!isLoopbackHost(hostname)) return null;
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure && url.protocol !== "http:" && url.protocol !== "ws:") return null;
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  const origin = new URL(portForwardOrigin(template, port));
  if (url.protocol === "ws:" || url.protocol === "wss:") {
    origin.protocol = template.protocol === "https:" ? "wss:" : "ws:";
  }
  return `${origin.protocol}//${origin.host}${url.pathname}${url.search}${url.hash}`;
}

const parentDomain = (template: PortForwardTemplate) => template.hostSuffix.replace(/^[^.]*\./, "");

/**
 * A wildcard DNS record sends every name under the forwarding domain to T3. Names that are
 * neither a forwarded port nor T3's own (the pattern without `{port}`, such as `t3.example.com`
 * for `{port}-t3.example.com`, or one of `appHosts`) should not reach T3 at all.
 */
export function isStrayPortForwardHost(
  template: PortForwardTemplate,
  hostHeader: string | undefined,
  appHosts: ReadonlySet<string>,
): boolean {
  if (!hostHeader) return false;
  const hostname = hostHeader.toLowerCase().replace(/:\d+$/, "");
  const parent = parentDomain(template);
  if (!hostname.endsWith(`.${parent}`)) return false;
  if (matchPortForwardHost(template, hostname) !== null || appHosts.has(hostname)) return false;
  const ownHost = `${template.labelPrefix.replace(/[-.]$/, "")}${
    template.labelPrefix === "" ? template.hostSuffix.replace(/^[-.]/, "") : template.hostSuffix
  }`;
  return hostname !== ownHost;
}

/** Sites allowed to embed forwarded origins: the template's parent domain and its subdomains. */
export function portForwardFrameAncestors(template: PortForwardTemplate): string {
  const parent = parentDomain(template);
  const port = template.portSuffix === "" ? "" : ":*";
  return `${template.protocol}//${parent}${port} ${template.protocol}//*.${parent}${port}`;
}

/**
 * The forwarded port and path an address names. Accepts `3000`, `localhost:3000/x`, a loopback
 * URL such as a pasted sign-in callback, or a forwarded URL.
 */
export function resolvePortForwardAddress(
  template: PortForwardTemplate,
  input: string,
): { readonly port: number; readonly path: string } | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  const address = /^\d{1,5}$/.test(trimmed)
    ? `http://localhost:${trimmed}/`
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(forwardedUrlFor(template, address) ?? address);
  } catch {
    return null;
  }
  const port = url.protocol === template.protocol ? matchPortForwardHost(template, url.host) : null;
  return port === null ? null : { port, path: `${url.pathname}${url.search}${url.hash}` };
}

/** The address a frame opens: it trades the ticket for the port's cookie, then loads `path`. */
export function portForwardAuthUrl(
  template: PortForwardTemplate,
  port: number,
  ticket: string,
  path?: string,
): string {
  const params = new URLSearchParams({ wsTicket: ticket });
  if (path !== undefined) params.set("next", path);
  return `${portForwardOrigin(template, port)}${PORT_FORWARD_AUTH_PATH}?${params}`;
}
