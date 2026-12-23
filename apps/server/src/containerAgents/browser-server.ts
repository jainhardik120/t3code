// oxlint-disable effecttsgo/node-builtin-import -- Runs in the browser container, outside the server's Effect runtime.
/** Runs inside a container agent's browser container, never in the T3 server's own process. */
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";

import { makeMcpHandler } from "./browser/mcp.ts";
import { makeRedact } from "./browser/redact.ts";
import { BrowserSession } from "./browser/session.ts";
import { makeBrowserTools } from "./browser/tools.ts";

interface BrowserServerConfig {
  readonly port: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly timezone?: string;
}

const config = JSON.parse(process.env.T3_BROWSER_CONFIG ?? "{}") as BrowserServerConfig;
const secrets = JSON.parse(await NodeFSP.readFile("/t3/secrets.json", "utf8")) as Readonly<
  Record<string, string>
>;
const redact = makeRedact(secrets);
const session = await BrowserSession.start({
  outDir: "/out",
  stateDir: "/t3/state",
  viewport: config.viewport,
  timezone: config.timezone,
  redact,
});
const handle = makeMcpHandler(makeBrowserTools({ session, secrets, redact }));
const server = NodeHttp.createServer((request, response) => {
  handle(request, response).catch(() => response.destroy());
});
server.listen(config.port, "127.0.0.1", () => {
  void NodeFSP.writeFile("/tmp/ready", "");
});

const stop = () => {
  server.close();
  // Closing the browser finishes the video.
  void session.close().finally(() => process.exit(0));
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
