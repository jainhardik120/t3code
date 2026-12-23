// This runs in the browser container, outside the server and its Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import -- Runs in the browser container, outside the server's Effect runtime.
import type * as NodeHttp from "node:http";

import type { BrowserTool } from "./tools.ts";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 1024 * 1024;

interface RpcRequest {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: {
    readonly protocolVersion?: string;
    readonly name?: string;
    readonly arguments?: Record<string, unknown>;
  };
}

const readBody = async (request: NodeHttp.IncomingMessage): Promise<string> => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * MCP over HTTP with one JSON answer per request: all that tools alone need. Calls run one at a
 * time, since they share one page.
 */
export function makeMcpHandler(tools: ReadonlyArray<BrowserTool>) {
  let queue: Promise<unknown> = Promise.resolve();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const answer = async (rpc: RpcRequest): Promise<Record<string, unknown>> => {
    switch (rpc.method) {
      case "initialize":
        return {
          result: {
            protocolVersion: rpc.params?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "browser", version: "1.0.0" },
          },
        };
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools: tools.map(({ run: _run, ...tool }) => tool) } };
      case "tools/call": {
        const tool = byName.get(rpc.params?.name ?? "");
        if (tool === undefined) return { error: { code: -32602, message: "Unknown tool" } };
        const call = queue.then(() => tool.run(rpc.params?.arguments ?? {}));
        queue = call.catch(() => undefined);
        return { result: await call };
      }
      default:
        return { error: { code: -32601, message: "Method not found" } };
    }
  };

  return async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> => {
    // The pages under review share this localhost. A browser marks every cross-site POST with an
    // Origin, which the agent's own client never sends.
    if (request.headers.origin !== undefined) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    let rpc: RpcRequest;
    try {
      rpc = JSON.parse(await readBody(request)) as RpcRequest;
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (rpc.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...(await answer(rpc)) });
    response.writeHead(200, { "content-type": "application/json" }).end(body);
  };
}
