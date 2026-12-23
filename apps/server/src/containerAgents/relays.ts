// oxlint-disable effecttsgo/node-builtin-import -- Relays raw sockets between the container and the host.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

/** Hosts an agent without internet access still reaches: Claude's own API. */
const CLAUDE_API_HOSTS: ReadonlySet<string> = new Set(["api.anthropic.com"]);

/** Linux caps a socket path at 108 bytes, terminator included. */
export const SOCKET_PATH_MAX_BYTES = 107;

export interface Relay {
  readonly close: () => Promise<void>;
}

const pipeBoth = (left: NodeNet.Socket, right: NodeNet.Socket) => {
  const end = () => {
    left.destroy();
    right.destroy();
  };
  left.on("error", end).on("close", end);
  right.on("error", end).on("close", end);
  left.pipe(right);
  right.pipe(left);
};

const listen = async (server: NodeNet.Server, socketPath: string): Promise<Relay> => {
  const sockets = new Set<NodeNet.Socket>();
  server.on("connection", (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  // A crash leaves the old socket file behind, and binding over it fails.
  await NodeFSP.rm(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
};

/** Carries connections on `socketPath` to one port of this machine's localhost. */
export const relayLocalPort = (socketPath: string, port: number): Promise<Relay> =>
  listen(
    NodeNet.createServer((client) => {
      pipeBoth(client, NodeNet.connect({ port, host: "localhost" }));
    }),
    socketPath,
  );

/** An HTTPS proxy on `socketPath` that opens tunnels to Claude's API and refuses everything else. */
export const relayClaudeApi = (socketPath: string): Promise<Relay> => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(403).end();
  });
  server.on("connect", (request, client: NodeNet.Socket, head: Buffer) => {
    const [host, port] = (request.url ?? "").split(":");
    if (host === undefined || !CLAUDE_API_HOSTS.has(host) || port !== "443") {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = NodeNet.connect({ port: 443, host }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      pipeBoth(client, upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return listen(server, socketPath);
};
