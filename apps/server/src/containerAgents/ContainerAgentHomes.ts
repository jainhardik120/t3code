import { type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

/** What a thread's container runs, copied when the thread starts so later repository edits cannot change it. */
export const ContainerAgentSpec = Schema.Struct({
  name: Schema.String,
  prompt: Schema.String,
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  disallowedTools: Schema.Array(Schema.String),
  parameters: Schema.Record(Schema.String, Schema.String),
  internet: Schema.Boolean,
  localPorts: Schema.Array(Schema.Int),
  /** Absolute build context. */
  context: Schema.String,
  browser: Schema.optionalKey(
    Schema.Struct({ viewport: Schema.Struct({ width: Schema.Int, height: Schema.Int }) }),
  ),
  /** Store keys by the name the agent uses. Read when the browser starts, so a changed one applies. */
  secrets: Schema.Record(Schema.String, Schema.String),
});
export type ContainerAgentSpec = typeof ContainerAgentSpec.Type;
export const ContainerAgentSpecJson = Schema.fromJsonString(ContainerAgentSpec);

export interface ContainerAgentHome {
  /** Names this thread's containers and image, unique across T3 servers on one Docker daemon. */
  readonly id: string;
  readonly root: string;
  readonly specFile: string;
  readonly dockerfile: string;
  /** Mounted at /out: the thread's workspace on this machine. */
  readonly out: string;
  /** The agent's Claude home: its history, kept so a stopped thread can resume. */
  readonly claude: string;
  readonly sockets: string;
  /** The browser's profile and cookies. The agent cannot read this folder or the next file. */
  readonly browserState: string;
  readonly browserSecrets: string;
}

export class ContainerAgentHomes extends Context.Service<
  ContainerAgentHomes,
  {
    readonly root: string;
    /** Labels every container this server owns, so another server's are left alone. */
    readonly owner: string;
    readonly forThread: (threadId: ThreadId) => Effect.Effect<ContainerAgentHome>;
  }
>()("t3/containerAgents/ContainerAgentHomes") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = path.join(config.stateDir, "container-agents");
  // Short, because a home's path also holds sockets, whose paths the kernel caps.
  const shortHash = (text: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(
      Effect.map((bytes) => Hex.encode(bytes).slice(0, 12)),
      Effect.orDie,
    );
  const owner = yield* shortHash(root);
  return ContainerAgentHomes.of({
    root,
    owner,
    forThread: Effect.fn("ContainerAgentHomes.forThread")(function* (threadId) {
      const id = yield* shortHash(`${root}\n${threadId}`);
      const home = path.join(root, id);
      return {
        id,
        root: home,
        specFile: path.join(home, "agent.json"),
        dockerfile: path.join(home, "Dockerfile"),
        out: path.join(home, "out"),
        claude: path.join(home, "claude"),
        sockets: path.join(home, "s"),
        browserState: path.join(home, "browser"),
        browserSecrets: path.join(home, "browser-secrets.json"),
      };
    }),
  });
});

export const layer = Layer.effect(ContainerAgentHomes, make);
