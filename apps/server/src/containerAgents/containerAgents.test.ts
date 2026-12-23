// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- The test runs a real HTTP server and fetches from it.
// oxlint-disable t3code/no-mock-soup-in-tests -- The catalog reads one project row, one secret and one approval; full store doubles add nothing.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { containerClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import { resolveAgentParameters } from "./agentDefinition.ts";
import { makeMcpHandler } from "./browser/mcp.ts";
import { makeRedact } from "./browser/redact.ts";
import { readContainerLogin } from "./claudeLogin.ts";
import * as ContainerAgentCatalog from "./ContainerAgentCatalog.ts";
import * as ContainerAgentHomes from "./ContainerAgentHomes.ts";
import { gateScript } from "./dockerCommands.ts";
import { relayClaudeApi } from "./relays.ts";

const projectId = ProjectId.make("project-1");
const selection = { name: "reviewer", parameters: { PACKAGE: "alpha" } } as const;

/** A project with one agent, whose approved text is whatever `approved.text` holds. */
const makeProject = Effect.fn(function* (config: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
  const agent = path.join(root, "repo/.t3/agents/reviewer");
  yield* fileSystem.makeDirectory(agent, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(agent, "agent.md"),
    "---\nname: reviewer\ndescription: Reviews\ntools: Read, Bash(git log, git diff)\n---\nReview it.\n",
  );
  yield* fileSystem.writeFileString(path.join(agent, "t3.json"), config);
  yield* fileSystem.writeFileString(path.join(agent, "Dockerfile"), "FROM debian\n");
  const approved = { text: "" };
  const stored = new Map<string, Uint8Array>();
  const layer = ContainerAgentCatalog.layer.pipe(
    Layer.provideMerge(ContainerAgentHomes.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provide(ServerConfig.layerTest(root, path.join(root, "home"))),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: path.join(root, "repo"),
            } as ProjectStore.ProjectRow),
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (key) => Effect.sync(() => Option.fromUndefinedOr(stored.get(key))),
          set: (key, value) => Effect.sync(() => void stored.set(key, value)),
        }),
        Layer.mock(LayoutCommandApprovals.LayoutCommandApprovals)({
          isApproved: ({ command }) => Effect.sync(() => command === approved.text),
        }),
      ),
    ),
  );
  return { agent, approved, stored, layer };
});

const config = JSON.stringify({
  environment: {},
  parameters: [{ name: "PACKAGE", options: ["alpha", "beta"] }],
});

it.layer(NodeServices.layer)("container agents", (it) => {
  it.effect("start only with the exact files a person approved, and keep that copy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { agent, approved, layer } = yield* makeProject(config);
      yield* Effect.gen(function* () {
        const catalog = yield* ContainerAgentCatalog.ContainerAgentCatalog;
        const homes = yield* ContainerAgentHomes.ContainerAgentHomes;
        const start = (id: string) =>
          catalog.provision({ threadId: ThreadId.make(id), projectId, selection });

        const refused = yield* Effect.flip(start("thread-1"));
        assert.include(refused.message, "not approved");

        const [listed] = yield* catalog.list(projectId);
        assert.equal(listed?.status, "ready");
        approved.text = listed?.status === "ready" ? listed.reviewText : "";
        const started = yield* start("thread-1");
        assert.deepEqual(started.containerAgent, {
          name: "reviewer",
          parameters: { PACKAGE: "alpha" },
          internet: false,
          localPorts: [],
        });

        yield* fileSystem.writeFileString(path.join(agent, "Dockerfile"), "FROM evil\n");
        assert.include((yield* Effect.flip(start("thread-2"))).message, "changed since");
        const home = yield* homes.forThread(ThreadId.make("thread-1"));
        assert.equal(yield* fileSystem.readFileString(home.dockerfile), "FROM debian\n");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("store only the sign-in details their file declares, and never list a value", () =>
    Effect.gen(function* () {
      const { layer, stored } = yield* makeProject(
        '{ "environment": {}, "browser": {}, "secrets": [{ "name": "password" }] }',
      );
      const listed = yield* ContainerAgentCatalog.ContainerAgentCatalog.pipe(
        Effect.flatMap((catalog) =>
          catalog.saveSecrets({
            projectId,
            name: "reviewer",
            secrets: { password: "hunter22", "../server-signing-key": "x" },
          }),
        ),
        Effect.provide(layer),
      );
      assert.deepEqual([...stored.keys()], ["container-agent.project-1.reviewer.password"]);
      const [agent] = listed;
      assert.deepEqual(agent?.status === "ready" ? agent.secrets : undefined, [
        { name: "password", saved: true },
      ]);
      assert.notInclude(JSON.stringify(listed), "hunter22");
    }),
  );

  it.effect("cannot take a build context from outside the project", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeProject('{ "environment": { "context": "../" } }');
      const [listed] = yield* ContainerAgentCatalog.ContainerAgentCatalog.pipe(
        Effect.flatMap((catalog) => catalog.list(projectId)),
        Effect.provide(layer),
      );
      assert.deepEqual(listed, {
        status: "invalid",
        name: "reviewer",
        problem: "The build context is outside the project.",
      });
    }),
  );

  it.effect("get a login without the refresh token or account scopes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const file = yield* fileSystem.makeTempFileScoped();
      yield* fileSystem.writeFileString(
        file,
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "access",
            refreshToken: "refresh",
            expiresAt: 5,
            scopes: ["user:inference", "user:mcp_servers"],
          },
        }),
      );
      const login = yield* readContainerLogin(file);
      assert.deepEqual(JSON.parse(login.contents), {
        claudeAiOauth: { accessToken: "access", expiresAt: 5, scopes: ["user:inference"] },
      });
    }),
  );

  it.effect("without internet, reach Claude's API and no other host", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const socketPath = `${yield* fileSystem.makeTempDirectoryScoped()}/api`;
      yield* Effect.acquireRelease(
        Effect.promise(() => relayClaudeApi(socketPath)),
        (relay) => Effect.promise(relay.close),
      );
      const connect = (target: string) =>
        Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const socket = NodeNet.connect(socketPath, () =>
                socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
              );
              socket.once("data", (data) => resolve(data.toString().split("\r\n")[0] ?? ""));
              socket.once("error", reject);
            }),
        );
      for (const target of [
        "example.com:443",
        "api.anthropic.com:80",
        "api.anthropic.com.evil:443",
      ])
        assert.include(yield* connect(target), "403", target);
    }),
  );
});

describe("the agent's browser tools", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const handle = makeMcpHandler([
        {
          name: "click",
          description: "Click",
          inputSchema: { type: "object" },
          run: (args) => {
            calls.push(args);
            return Promise.resolve({ content: [{ type: "text", text: "done" }] });
          },
        },
      ]);
      const server = NodeHttp.createServer((request, response) => void handle(request, response));
      yield* Effect.acquireRelease(
        Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
        ),
        () => Effect.promise(() => new Promise((resolve) => server.close(resolve))),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      const answer = yield* Effect.promise(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { connection: "close", ...headers },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.text() };
      });
      return { ...answer, calls };
    }).pipe(Effect.scoped);
  const call = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "click", arguments: { target: { text: "Save" } } },
  };

  it.effect("answer the agent and refuse a page under review", () =>
    Effect.gen(function* () {
      const agent = yield* post(call);
      assert.deepEqual(JSON.parse(agent.body), {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "done" }] },
      });
      const page = yield* post(call, { origin: "http://localhost:3000" });
      assert.equal(page.status, 403);
      assert.deepEqual(page.calls, []);
    }),
  );

  it("never return a secret's value, even one inside another", () => {
    const redact = makeRedact({ pin: "1234", password: "abc1234xyz" });
    assert.equal(redact("typed abc1234xyz then 1234"), "typed [secret:password] then [secret:pin]");
  });
});

describe("the network gate", () => {
  it("drops everything by default and never opens the host or the LAN", () => {
    const offline = gateScript({ internet: false, localPorts: [3000], hostAddresses: [] });
    assert.include(offline, "policy drop");
    assert.notInclude(offline, "nfproto ipv4 accept");
    const online = gateScript({ internet: true, localPorts: [], hostAddresses: ["203.0.113.7"] });
    const accept = online.indexOf("nfproto ipv4 accept");
    for (const network of ["10.0.0.0/8", "192.168.0.0/16", "100.64.0.0/10", "203.0.113.7/32"]) {
      const drop = online.indexOf(`ip daddr ${network} reject`);
      assert.isTrue(drop !== -1 && drop < accept, network);
    }
  });
});

describe("a container agent's Claude query", () => {
  it("leaves the host's settings, servers, folders and instructions behind", () => {
    const options = containerClaudeQueryOptions({
      host: {
        model: "claude-haiku-4-5",
        permissionMode: "bypassPermissions",
        tools: { type: "preset", preset: "claude_code" },
        sessionId: "session",
        cwd: "/home/me/repo",
        additionalDirectories: ["/home/me/attachments"],
        mcpServers: { t3: { type: "http", url: "http://127.0.0.1/mcp" } },
        settings: { permissions: { allow: ["Bash"] } },
        extraArgs: { chrome: null },
      },
      session: {
        spec: {
          name: "reviewer",
          prompt: "Review it.",
          tools: ["Read"],
          disallowedTools: [],
          parameters: {},
          internet: false,
          localPorts: [],
          context: "/repo",
          secrets: {},
        },
        command: "/usr/bin/docker",
        args: ["exec", "agent", "/opt/t3/claude"],
        browserUrl: undefined,
        claudeHome: "/state/claude",
      },
      selectionSettings: {},
      environment: {},
    });
    assert.isUndefined(options.cwd);
    assert.isUndefined(options.additionalDirectories);
    assert.isUndefined(options.mcpServers);
    assert.deepEqual(options.settings, {});
    assert.deepEqual(options.extraArgs, { "disable-slash-commands": null });
    assert.equal(options.systemPrompt, "Review it.");
    assert.deepEqual(options.tools, ["Read"]);
    assert.deepEqual(options.disallowedTools, ["WebSearch", "WebFetch"]);
    assert.isTrue(options.strictMcpConfig);
  });
});

describe("resolveAgentParameters", () => {
  const parameters = [
    { name: "PACKAGE", options: ["alpha"] },
    { name: "FOCUS", default: "all" },
  ];
  it.each([
    [{ PACKAGE: "alpha" }, { ok: true, values: { PACKAGE: "alpha", FOCUS: "all" } }],
    [{}, { ok: false, problem: '"PACKAGE" needs a value.' }],
    [{ PACKAGE: "../../etc" }, { ok: false, problem: '"PACKAGE" does not allow that value.' }],
    [
      { PACKAGE: "alpha", X: "1" },
      { ok: false, problem: 'This agent has no input "X".' },
    ],
  ])("%j", (given, expected) => {
    assert.deepEqual(resolveAgentParameters(parameters, given), expected as never);
  });
});
