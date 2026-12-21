// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";

import { ContainerAgentError, type ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { LOGIN_RENEWAL_WINDOW_MS, readContainerLogin } from "./claudeLogin.ts";
import * as ContainerAgentHomes from "./ContainerAgentHomes.ts";
import {
  agentContainer,
  agentImage,
  BROWSER_DOCKERFILE,
  BROWSER_IMAGE,
  BROWSER_PORT,
  browserContainer,
  buildArgs,
  createAgentArgs,
  createBrowserArgs,
  createGateArgs,
  execClaudeArgs,
  GATE_DOCKERFILE,
  GATE_IMAGE,
  gateContainer,
  gateScript,
  OWNER_LABEL,
} from "./dockerCommands.ts";
import { type Relay, relayClaudeApi, relayLocalPort, SOCKET_PATH_MAX_BYTES } from "./relays.ts";
import { API_SOCKET, portSocket } from "./socketNames.ts";

const BUILD_TIMEOUT = "30 minutes";
const LOGIN_CHECK_INTERVAL = "1 minute";
const BUILD_ERROR_TAIL_LENGTH = 1_500;

const encodeSecrets = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const decodeSpec = Schema.decodeEffect(ContainerAgentHomes.ContainerAgentSpecJson);

export interface ContainerAgentSession {
  readonly spec: ContainerAgentHomes.ContainerAgentSpec;
  /** Runs Claude inside the container; the caller's Claude arguments follow. */
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Where the agent's browser tools listen, when it has a browser. */
  readonly browserUrl: string | undefined;
  /** The container's Claude home as this machine sees it. */
  readonly claudeHome: string;
  /** Stops the container and keeps its files. A newer session of the same thread is left running. */
  readonly release: Effect.Effect<void>;
}

/** Builds, runs, and removes the containers of threads that run as a container agent. */
export class ContainerAgentRuntime extends Context.Service<
  ContainerAgentRuntime,
  {
    readonly open: (input: {
      readonly threadId: ThreadId;
      readonly claudeBinary: string;
      /** The Claude home on this machine whose login the agent uses. */
      readonly loginHome: string;
      /** True when the provider's own environment carries a key, so no login is copied. */
      readonly hasEnvironmentKey: boolean;
    }) => Effect.Effect<ContainerAgentSession, ContainerAgentError>;
    /** Removes a deleted thread's containers, image, and history. Its /out folder stays. */
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ContainerAgentError>;
  }
>()("t3/containerAgents/ContainerAgentRuntime") {}

const failed =
  (operation: ContainerAgentError["operation"], detail: string) =>
  (cause: unknown): ContainerAgentError =>
    new ContainerAgentError({ operation, detail, cause });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ProcessRunner.ProcessRunner;
  const homes = yield* ContainerAgentHomes.ContainerAgentHomes;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const layerScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<string>();
  const live = new Map<string, Scope.Closeable>();
  const user = NodeOS.userInfo();

  const locate = (command: string) =>
    resolveCommandPath(command).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const dockerPath = Effect.fn("ContainerAgentRuntime.dockerPath")(function* () {
    const found = yield* locate("docker");
    if (found === null) {
      return yield* new ContainerAgentError({
        operation: "run",
        detail: "Container agents need Docker, which was not found on this machine.",
      });
    }
    return found;
  });

  const run = Effect.fn("ContainerAgentRuntime.docker")(function* (
    args: ReadonlyArray<string>,
    options: Pick<ProcessRunner.ProcessRunInput, "timeout" | "stdin" | "env"> = {},
  ) {
    return yield* processes.run({
      command: yield* dockerPath(),
      args,
      timeout: "2 minutes",
      outputMode: "truncate",
      ...options,
    });
  });
  const succeeds = (args: ReadonlyArray<string>) =>
    run(args).pipe(
      Effect.map((result) => result.code === 0),
      Effect.orElseSucceed(() => false),
    );
  const mustRun = Effect.fn("ContainerAgentRuntime.mustRun")(function* (
    args: ReadonlyArray<string>,
    operation: ContainerAgentError["operation"],
    detail: string,
    options?: Parameters<typeof run>[1],
  ) {
    const result = yield* run(args, options).pipe(
      Effect.catchTags({
        ProcessSpawnError: (cause) => Effect.fail(failed(operation, detail)(cause)),
        ProcessStdinError: (cause) => Effect.fail(failed(operation, detail)(cause)),
        ProcessOutputLimitError: (cause) => Effect.fail(failed(operation, detail)(cause)),
        ProcessReadError: (cause) => Effect.fail(failed(operation, detail)(cause)),
        ProcessTimeoutError: (cause) =>
          Effect.fail(failed(operation, `${detail} It timed out.`)(cause)),
      }),
    );
    if (result.code !== 0) {
      const output = result.stderr.trim().slice(-BUILD_ERROR_TAIL_LENGTH);
      return yield* new ContainerAgentError({
        operation,
        detail: output.length === 0 ? detail : `${detail}\n\n${output}`,
      });
    }
  });

  const stopContainers = (home: ContainerAgentHomes.ContainerAgentHome) =>
    Effect.all(
      [
        // The browser finishes its video first.
        run(["stop", "-t", "15", browserContainer(home)]).pipe(Effect.ignore),
        run(["stop", "-t", "2", agentContainer(home)]).pipe(Effect.ignore),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.andThen(run(["stop", "-t", "2", gateContainer(home)])), Effect.ignore);
  const ensureImage = Effect.fn("ContainerAgentRuntime.ensureImage")(function* (
    image: string,
    dockerfile: string,
    detail: string,
  ) {
    if (yield* succeeds(["image", "inspect", image])) return;
    yield* mustRun(["build", "--tag", image, "-"], "build", detail, {
      stdin: dockerfile,
      timeout: BUILD_TIMEOUT,
    });
  });

  const forgetSecrets = (homeRoot: string) =>
    Effect.forEach(
      [path.join("claude", ".credentials.json"), "browser-secrets.json"],
      (file) => fileSystem.remove(path.join(homeRoot, file), { force: true }).pipe(Effect.ignore),
      { discard: true },
    );

  // A crashed server leaves its containers running with nobody to stop them, and their secrets.
  const swept = yield* Deferred.make<void>();
  yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(homes.root))) return;
    const entries = yield* fileSystem.readDirectory(homes.root);
    yield* Effect.forEach(entries, (entry) => forgetSecrets(path.join(homes.root, entry)), {
      discard: true,
    });
    const listed = yield* run(["ps", "--quiet", "--filter", `label=${OWNER_LABEL}=${homes.owner}`]);
    const ids = listed.stdout.split("\n").filter((id) => id.length > 0);
    if (ids.length > 0) yield* run(["stop", "-t", "15", ...ids]);
  }).pipe(Effect.ignore, Effect.ensuring(Deferred.succeed(swept, undefined)), Effect.forkScoped);

  const claudeCopy = Effect.fn("ContainerAgentRuntime.claudeCopy")(function* (binary: string) {
    const found = yield* locate(binary).pipe(
      Effect.flatMap((file) => fileSystem.realPath(file ?? binary)),
      Effect.mapError(failed("run", "Could not find Claude Code on this machine.")),
    );
    const info = yield* fileSystem
      .stat(found)
      .pipe(Effect.mapError(failed("run", "Could not read the Claude Code program.")));
    const copy = path.join(homes.root, "bin", `${path.basename(found)}-${info.size}`);
    if (yield* fileSystem.exists(copy).pipe(Effect.orElseSucceed(() => false))) return copy;
    // Claude Code deletes old versions as it updates, which would break the mount of a container
    // made with one. A hard link keeps the file without a second copy.
    yield* fileSystem
      .makeDirectory(path.dirname(copy), { recursive: true })
      .pipe(
        Effect.andThen(
          fileSystem
            .link(found, copy)
            .pipe(
              Effect.catch(() =>
                fileSystem
                  .copyFile(found, `${copy}.partial`)
                  .pipe(Effect.andThen(fileSystem.rename(`${copy}.partial`, copy))),
              ),
            ),
        ),
        Effect.mapError(failed("run", "Could not prepare Claude Code for the container.")),
      );
    return copy;
  });

  const copyLogin = Effect.fn("ContainerAgentRuntime.copyLogin")(function* (input: {
    readonly home: ContainerAgentHomes.ContainerAgentHome;
    readonly claudeBinary: string;
    readonly loginHome: string;
  }) {
    const source = path.join(input.loginHome, ".credentials.json");
    const read = readContainerLogin(source).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.mapError(
        failed(
          "run",
          "Could not read this machine's Claude login. Sign in to Claude and try again.",
        ),
      ),
    );
    let login = yield* read;
    if (login.expiresAt - (yield* Clock.currentTimeMillis) < LOGIN_RENEWAL_WINDOW_MS) {
      // Only Claude renews its login, and it does so on a request.
      yield* processes
        .run({
          command: input.claudeBinary,
          args: [
            "--print",
            "--model=haiku",
            "--tools=",
            "--setting-sources=",
            "--strict-mcp-config",
            "--no-session-persistence",
          ],
          stdin: "Reply with OK.",
          cwd: input.home.root,
          env: { ...hostEnvironment, CLAUDE_CONFIG_DIR: input.loginHome },
        })
        .pipe(Effect.ignore);
      login = yield* read;
    }
    const target = path.join(input.home.claude, ".credentials.json");
    const current = yield* fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => ""));
    if (current === login.contents) return;
    // Renamed into place, since Claude may read it at any moment.
    yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(`${target}.next`, login.contents, { mode: 0o600 });
      yield* fileSystem.rename(`${target}.next`, target);
    }).pipe(Effect.mapError(failed("run", "Could not hand the Claude login to the container.")));
  });

  const openRelays = Effect.fn("ContainerAgentRuntime.openRelays")(function* (
    home: ContainerAgentHomes.ContainerAgentHome,
    spec: ContainerAgentHomes.ContainerAgentSpec,
  ) {
    const relay = Effect.fnUntraced(function* (
      name: string,
      listen: (socketPath: string) => Promise<Relay>,
    ) {
      const socketPath = path.join(home.sockets, name);
      if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX_BYTES) {
        return yield* new ContainerAgentError({
          operation: "run",
          detail: "The T3 data folder's path is too long for container agents.",
        });
      }
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => listen(socketPath),
          catch: failed("run", "Could not open the container's connection to this machine."),
        }),
        (opened) => Effect.promise(opened.close),
      );
    });
    yield* fileSystem
      .makeDirectory(home.sockets, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(failed("run", "Could not create the container's socket folder.")));
    if (!spec.internet) yield* relay(API_SOCKET, relayClaudeApi);
    yield* Effect.forEach(
      spec.localPorts,
      (port) => relay(portSocket(port), (socketPath) => relayLocalPort(socketPath, port)),
      { discard: true },
    );
  });

  const ensureContainers = Effect.fn("ContainerAgentRuntime.ensureContainers")(function* (
    home: ContainerAgentHomes.ContainerAgentHome,
    spec: ContainerAgentHomes.ContainerAgentSpec,
    claudeBinary: string,
  ) {
    // The agent joins the gate's network, so neither works without the other.
    if (yield* succeeds(["container", "inspect", agentContainer(home), gateContainer(home)]))
      return;
    yield* ensureImage(GATE_IMAGE, GATE_DOCKERFILE, "Could not build T3's network gate image.");
    yield* mustRun(
      buildArgs(home, spec, user),
      "build",
      "The agent's Dockerfile did not build. Fix it, then start a new thread: this one keeps the files it started with.",
      {
        timeout: BUILD_TIMEOUT,
        env: { ...hostEnvironment, DOCKER_BUILDKIT: "1" },
      },
    );
    yield* run(["rm", "--force", agentContainer(home), gateContainer(home)]).pipe(Effect.ignore);
    const hostAddresses = Object.values(NodeOS.networkInterfaces())
      .flatMap((addresses) => addresses ?? [])
      .flatMap((address) => (address.family === "IPv4" ? [address.address] : []));
    const agentHome = path.join(home.root, "home");
    yield* fileSystem
      .makeDirectory(agentHome, { recursive: true })
      .pipe(Effect.mapError(failed("run", "Could not create the agent's home folder.")));
    yield* mustRun(
      createGateArgs(home, homes.owner, gateScript({ ...spec, hostAddresses })),
      "run",
      "Could not create the container's network gate.",
    );
    yield* mustRun(
      createAgentArgs({ home, owner: homes.owner, user, claudeBinary, agentHome }),
      "run",
      "Could not create the agent's container.",
    );
  });

  const waitForFile = Effect.fn("ContainerAgentRuntime.waitForFile")(function* (
    container: string,
    file: string,
    detail: string,
  ) {
    const found = yield* succeeds(["exec", container, "test", "-f", file]).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("200 millis"),
        times: 100,
        until: (done) => done,
      }),
    );
    if (found === true) return;
    const logs = yield* run(["logs", "--tail", "20", container]).pipe(
      Effect.map((result) => result.stderr.trim().slice(-BUILD_ERROR_TAIL_LENGTH)),
      Effect.orElseSucceed(() => ""),
    );
    return yield* new ContainerAgentError({
      operation: "run",
      detail: logs.length === 0 ? detail : `${detail}\n\n${logs}`,
    });
  });

  const startBrowser = Effect.fn("ContainerAgentRuntime.startBrowser")(function* (
    home: ContainerAgentHomes.ContainerAgentHome,
    spec: ContainerAgentHomes.ContainerAgentSpec,
    viewport: { readonly width: number; readonly height: number },
  ) {
    if (yield* HostProcess.IsExecutable) {
      return yield* new ContainerAgentError({
        operation: "run",
        detail:
          "Agents with a browser need T3 Code installed as a package, not the single-file program.",
      });
    }
    yield* ensureImage(BROWSER_IMAGE, BROWSER_DOCKERFILE, "Could not build T3's browser image.");
    const values = yield* Effect.forEach(Object.entries(spec.secrets), ([name, key]) =>
      secretStore
        .get(key)
        .pipe(
          Effect.map(
            (value) =>
              [
                name,
                new TextDecoder().decode(Option.getOrElse(value, () => new Uint8Array())),
              ] as const,
          ),
        ),
    ).pipe(Effect.mapError(failed("run", "Could not read the agent's sign-in details.")));
    const fromSource = import.meta.url.endsWith(".ts");
    const entry = yield* path
      .fromFileUrl(
        new URL(
          fromSource ? "./browser-server.ts" : "./containerAgents/browser-server.mjs",
          import.meta.url,
        ),
      )
      .pipe(Effect.orDie);
    const folder = fromSource ? path.dirname(entry) : path.dirname(path.dirname(entry));
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(home.browserState, { recursive: true, mode: 0o700 });
      yield* fileSystem.writeFileString(
        home.browserSecrets,
        encodeSecrets(Object.fromEntries(values)),
        { mode: 0o600 },
      );
    }).pipe(Effect.mapError(failed("run", "Could not prepare the agent's browser.")));
    // Made new each time: everything worth keeping is in its folders, and an update may have
    // moved the program it runs.
    yield* run(["rm", "--force", browserContainer(home)]).pipe(Effect.ignore);
    yield* mustRun(
      createBrowserArgs({
        home,
        owner: homes.owner,
        user,
        viewport,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        program: { folder, entry: path.relative(folder, entry) },
      }),
      "run",
      "Could not create the agent's browser.",
    );
    yield* mustRun(
      ["start", browserContainer(home)],
      "run",
      "Could not start the agent's browser.",
    );
    yield* waitForFile(browserContainer(home), "/tmp/ready", "The agent's browser did not start.");
  });

  const start = Effect.fn("ContainerAgentRuntime.start")(function* (
    home: ContainerAgentHomes.ContainerAgentHome,
    spec: ContainerAgentHomes.ContainerAgentSpec,
  ) {
    yield* mustRun(["start", gateContainer(home)], "run", "Could not start the network gate.");
    // Nothing may run before the rules are in place.
    yield* waitForFile(
      gateContainer(home),
      "/run/ready",
      "The container's network rules did not come up, so the agent was not started.",
    );
    if (spec.browser !== undefined) yield* startBrowser(home, spec, spec.browser.viewport);
    yield* mustRun(
      ["start", agentContainer(home)],
      "run",
      "Could not start the agent's container.",
    );
  });

  const closeLive = Effect.fn("ContainerAgentRuntime.closeLive")(function* (id: string) {
    const scope = live.get(id);
    if (scope === undefined) return;
    live.delete(id);
    yield* Scope.close(scope, Exit.void);
  });

  const open: ContainerAgentRuntime["Service"]["open"] = Effect.fn("ContainerAgentRuntime.open")(
    function* ({ threadId, claudeBinary, loginHome, hasEnvironmentKey }) {
      if (platform !== "linux") {
        return yield* new ContainerAgentError({
          operation: "run",
          detail: "Container agents run on Linux machines only for now.",
        });
      }
      yield* Deferred.await(swept);
      const home = yield* homes.forThread(threadId);
      const spec = yield* fileSystem
        .readFileString(home.specFile)
        .pipe(
          Effect.flatMap(decodeSpec),
          Effect.mapError(
            failed(
              "run",
              "This thread's container agent is gone. Start a new thread with /subagent.",
            ),
          ),
        );
      const command = yield* dockerPath();
      return yield* locks.withLock(
        home.id,
        Effect.gen(function* () {
          // Ends anything the previous Claude process left running before a new one takes over.
          yield* closeLive(home.id);
          const scope = yield* Scope.fork(layerScope);
          live.set(home.id, scope);
          yield* Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              // First, because a server told to exit may not live to see the containers stop.
              forgetSecrets(home.root).pipe(Effect.andThen(stopContainers(home))),
            );
            yield* ensureContainers(home, spec, yield* claudeCopy(claudeBinary));
            if (!hasEnvironmentKey) {
              const login = copyLogin({ home, claudeBinary, loginHome });
              yield* login;
              yield* login.pipe(
                Effect.ignore,
                Effect.schedule(Schedule.spaced(LOGIN_CHECK_INTERVAL)),
                Effect.forkScoped,
              );
            }
            yield* openRelays(home, spec);
            yield* start(home, spec);
          }).pipe(
            Scope.provide(scope),
            Effect.onError(() => closeLive(home.id)),
          );
          return {
            spec,
            command,
            args: execClaudeArgs(home, spec),
            browserUrl:
              spec.browser === undefined ? undefined : `http://127.0.0.1:${BROWSER_PORT}/mcp`,
            claudeHome: home.claude,
            release: locks.withLock(
              home.id,
              Effect.suspend(() =>
                live.get(home.id) === scope ? closeLive(home.id) : Effect.void,
              ),
            ),
          } satisfies ContainerAgentSession;
        }),
      );
    },
  );

  const remove: ContainerAgentRuntime["Service"]["remove"] = Effect.fn(
    "ContainerAgentRuntime.remove",
  )(function* (threadId) {
    const home = yield* homes.forThread(threadId);
    if (!(yield* fileSystem.exists(home.specFile).pipe(Effect.orElseSucceed(() => false)))) return;
    yield* locks.withLock(
      home.id,
      Effect.gen(function* () {
        yield* closeLive(home.id);
        yield* run([
          "rm",
          "--force",
          browserContainer(home),
          agentContainer(home),
          gateContainer(home),
        ]).pipe(Effect.mapError(failed("remove", "Could not remove the agent's container.")));
        yield* run(["image", "rm", agentImage(home)]).pipe(Effect.ignore);
        const entries = yield* fileSystem.readDirectory(home.root);
        // The spec goes last, so a failed removal is retried in full.
        for (const entry of entries.filter((name) => name !== "out" && name !== "agent.json")) {
          yield* fileSystem.remove(path.join(home.root, entry), { recursive: true });
        }
        yield* fileSystem.remove(home.specFile);
      }).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.fail(failed("remove", "Could not remove the agent's files.")(cause)),
        }),
      ),
    );
  });

  return ContainerAgentRuntime.of({ open, remove });
});

export const layer = Layer.effect(ContainerAgentRuntime, make);
