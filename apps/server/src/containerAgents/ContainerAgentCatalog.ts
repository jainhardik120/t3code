import {
  CONTAINER_AGENTS_DIRECTORY,
  ContainerAgentError,
  ContainerAgentFile,
  ContainerAgentName,
  type ContainerAgentSelection,
  type ContainerAgentsSaveSecretsInput,
  type ContainerAgentSummary,
  type ProjectId,
  type ThreadContainerAgent,
  type ThreadId,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import {
  type AgentDefinition,
  parseAgentDefinition,
  resolveAgentParameters,
} from "./agentDefinition.ts";
import * as ContainerAgentHomes from "./ContainerAgentHomes.ts";

const decodeAgentFile = Schema.decodeEffect(fromLenientJson(ContainerAgentFile));
const encodeSpec = Schema.encodeEffect(ContainerAgentHomes.ContainerAgentSpecJson);
const isAgentName = Schema.is(ContainerAgentName);

/** The approval row an agent's files are recorded under. */
export const approvalKind = (name: string) => `container-agent:${name}` as const;

const secretKey = (projectId: ProjectId, agent: string, name: string) =>
  `container-agent.${encodeURIComponent(projectId)}.${agent}.${name}`;

interface LoadedAgent {
  readonly name: ContainerAgentName;
  readonly definition: AgentDefinition;
  readonly file: ContainerAgentFile;
  readonly dockerfile: string;
  readonly dockerignore: string | undefined;
  readonly context: string;
  readonly unfilteredContext: boolean;
  readonly reviewText: string;
}

export class ContainerAgentCatalog extends Context.Service<
  ContainerAgentCatalog,
  {
    /** The agents a project declares now, broken ones included with the reason. */
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ContainerAgentSummary>, ContainerAgentError>;
    /** Stores what a person typed for an agent's sign-in details, and lists the agents again. */
    readonly saveSecrets: (
      input: ContainerAgentsSaveSecretsInput,
    ) => Effect.Effect<ReadonlyArray<ContainerAgentSummary>, ContainerAgentError>;
    /**
     * Copies an approved agent into the thread's own folder and returns what the thread records.
     * Repeating it for the same thread keeps the first copy, as a retried launch must.
     */
    readonly provision: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly selection: ContainerAgentSelection;
    }) => Effect.Effect<
      { readonly containerAgent: ThreadContainerAgent; readonly workspace: string },
      ContainerAgentError
    >;
  }
>()("t3/containerAgents/ContainerAgentCatalog") {}

const readFailed = (detail: string) => (cause: unknown) =>
  new ContainerAgentError({ operation: "read", detail, cause });

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const homes = yield* ContainerAgentHomes.ContainerAgentHomes;

  const projectRoot = Effect.fn("ContainerAgentCatalog.projectRoot")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(readFailed("Could not read the project.")));
    if (Option.isNone(project)) {
      return yield* new ContainerAgentError({ operation: "read", detail: "Project not found." });
    }
    return yield* fileSystem
      .realPath(project.value.workspaceRoot)
      .pipe(Effect.mapError(readFailed("Could not read the project folder.")));
  });

  // Symlinks resolve first, so a link in the repository cannot name a folder outside it.
  const inside = Effect.fn("ContainerAgentCatalog.inside")(function* (
    root: string,
    target: string,
    label: string,
  ) {
    const resolved = yield* fileSystem
      .realPath(target)
      .pipe(Effect.mapError(readFailed(`The ${label} does not exist.`)));
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new ContainerAgentError({
        operation: "read",
        detail: `The ${label} is outside the project.`,
      });
    }
    return resolved;
  });

  const read = (file: string, label: string) =>
    fileSystem.readFileString(file).pipe(Effect.mapError(readFailed(`Could not read ${label}.`)));
  const readOptional = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((text): string | undefined => text),
      Effect.orElseSucceed(() => undefined),
    );

  const load = Effect.fn("ContainerAgentCatalog.load")(function* (
    root: string,
    name: ContainerAgentName,
  ) {
    const folder = yield* inside(
      root,
      path.join(root, CONTAINER_AGENTS_DIRECTORY, name),
      "agent folder",
    );
    const agentText = yield* read(path.join(folder, "agent.md"), "agent.md");
    const configText = yield* read(path.join(folder, "t3.json"), "t3.json");
    const definition = yield* Effect.try({
      try: () => parseAgentDefinition(agentText),
      catch: readFailed("agent.md needs valid frontmatter followed by the prompt."),
    });
    if (definition.prompt.length === 0) {
      return yield* new ContainerAgentError({
        operation: "read",
        detail: "agent.md has no prompt.",
      });
    }
    const file = yield* decodeAgentFile(configText).pipe(
      Effect.mapError((cause) => readFailed(`t3.json is not valid: ${cause.message}`)(cause)),
    );
    if (file.secrets.length > 0 && file.browser === undefined) {
      return yield* new ContainerAgentError({
        operation: "read",
        detail: "t3.json lists secrets, which need a browser to type them.",
      });
    }
    const dockerfilePath = yield* inside(
      root,
      path.resolve(folder, file.environment.dockerfile),
      "Dockerfile",
    );
    const context = yield* inside(
      root,
      path.resolve(root, file.environment.context),
      "build context",
    );
    const dockerfile = yield* read(dockerfilePath, "the Dockerfile");
    const dockerignore = yield* readOptional(`${dockerfilePath}.dockerignore`);
    const contextIgnore = yield* readOptional(path.join(context, ".dockerignore"));
    const sections: ReadonlyArray<readonly [string, string | undefined]> = [
      ["t3.json", configText],
      ["Dockerfile", dockerfile],
      ["Dockerfile.dockerignore", dockerignore],
      ["agent.md", agentText],
    ];
    return {
      name,
      definition,
      file,
      dockerfile,
      dockerignore,
      context,
      // The agent's own folder is on screen for review, so nothing in it needs filtering.
      unfilteredContext:
        dockerignore === undefined && contextIgnore === undefined && context !== folder,
      reviewText: sections
        .flatMap(([title, text]) =>
          text === undefined ? [] : [`===== ${title} =====\n${text.trimEnd()}\n`],
        )
        .join("\n"),
    } satisfies LoadedAgent;
  });

  const isApproved = (projectId: ProjectId, agent: LoadedAgent) =>
    approvals
      .isApproved({ projectId, kind: approvalKind(agent.name), command: agent.reviewText })
      .pipe(Effect.mapError(readFailed("Could not read the container agent approvals.")));

  const isSecretSaved = (projectId: ProjectId, agent: string, name: string) =>
    secretStore
      .get(secretKey(projectId, agent, name))
      .pipe(
        Effect.map(Option.isSome),
        Effect.mapError(readFailed("Could not read the stored sign-in details.")),
      );

  const summarize = Effect.fn("ContainerAgentCatalog.summarize")(function* (
    projectId: ProjectId,
    agent: LoadedAgent,
  ) {
    return {
      status: "ready",
      name: agent.name,
      description: agent.definition.description,
      internet: agent.file.network.internet,
      localPorts: agent.file.network.localPorts,
      parameters: agent.file.parameters,
      browser: agent.file.browser !== undefined,
      secrets: yield* Effect.forEach(agent.file.secrets, (secret) =>
        isSecretSaved(projectId, agent.name, secret.name).pipe(
          Effect.map((saved) => ({ ...secret, saved })),
        ),
      ),
      approved: yield* isApproved(projectId, agent),
      reviewText: agent.reviewText,
      unfilteredContext: agent.unfilteredContext,
    } satisfies ContainerAgentSummary;
  });

  const list: ContainerAgentCatalog["Service"]["list"] = Effect.fn("ContainerAgentCatalog.list")(
    function* (projectId) {
      const root = yield* projectRoot(projectId);
      const entries = yield* fileSystem
        .readDirectory(path.join(root, CONTAINER_AGENTS_DIRECTORY))
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      return yield* Effect.forEach(
        entries.filter((entry) => !entry.startsWith(".")).toSorted(),
        Effect.fnUntraced(function* (entry) {
          if (!isAgentName(entry)) {
            return {
              status: "invalid",
              name: entry,
              problem: "Folder names use lowercase letters, digits and dashes.",
            } satisfies ContainerAgentSummary;
          }
          return yield* load(root, entry).pipe(
            Effect.flatMap((agent) => summarize(projectId, agent)),
            Effect.catchTags({
              ContainerAgentError: (error) =>
                Effect.succeed<ContainerAgentSummary>({
                  status: "invalid",
                  name: entry,
                  problem: error.detail,
                }),
            }),
          );
        }),
        { concurrency: 4 },
      );
    },
  );

  const saveSecrets: ContainerAgentCatalog["Service"]["saveSecrets"] = Effect.fn(
    "ContainerAgentCatalog.saveSecrets",
  )(function* ({ projectId, name, secrets }) {
    const agent = yield* load(yield* projectRoot(projectId), name);
    const declared = new Set(agent.file.secrets.map((secret) => secret.name));
    yield* Effect.forEach(
      // Only names the agent's own file declares, so a client cannot write other store entries.
      Object.entries(secrets).filter(([secret]) => declared.has(secret)),
      ([secret, value]) => {
        const key = secretKey(projectId, name, secret);
        return value === null
          ? secretStore.remove(key)
          : secretStore.set(key, new TextEncoder().encode(value));
      },
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ContainerAgentError({
            operation: "start",
            detail: "Could not store the sign-in details.",
            cause,
          }),
      ),
    );
    return yield* list(projectId);
  });

  const provision: ContainerAgentCatalog["Service"]["provision"] = Effect.fn(
    "ContainerAgentCatalog.provision",
  )(function* ({ threadId, projectId, selection }) {
    const root = yield* projectRoot(projectId);
    const agent = yield* load(root, selection.name);
    if (!(yield* isApproved(projectId, agent))) {
      return yield* new ContainerAgentError({
        operation: "start",
        detail: `"${agent.name}" was not approved, or its files changed since. Review it with /subagent and try again.`,
      });
    }
    const parameters = resolveAgentParameters(agent.file.parameters, selection.parameters);
    if (!parameters.ok) {
      return yield* new ContainerAgentError({ operation: "start", detail: parameters.problem });
    }
    for (const secret of agent.file.secrets) {
      if (!(yield* isSecretSaved(projectId, agent.name, secret.name))) {
        return yield* new ContainerAgentError({
          operation: "start",
          detail: `"${secret.label ?? secret.name}" is not set. Open /subagent and fill it in.`,
        });
      }
    }
    const home = yield* homes.forThread(threadId);
    const containerAgent: ThreadContainerAgent = {
      name: agent.name,
      parameters: parameters.values,
      internet: agent.file.network.internet,
      localPorts: agent.file.network.localPorts,
    };
    const write = Effect.gen(function* () {
      if (yield* fileSystem.exists(home.specFile)) return;
      yield* fileSystem.makeDirectory(home.root, { recursive: true, mode: 0o700 });
      yield* fileSystem.makeDirectory(home.out, { recursive: true });
      yield* fileSystem.makeDirectory(home.claude, { recursive: true, mode: 0o700 });
      yield* fileSystem.writeFileString(home.dockerfile, agent.dockerfile);
      if (agent.dockerignore !== undefined) {
        yield* fileSystem.writeFileString(`${home.dockerfile}.dockerignore`, agent.dockerignore);
      }
      // Last, since its presence marks the copy complete.
      yield* fileSystem.writeFileString(
        home.specFile,
        yield* encodeSpec({
          ...containerAgent,
          prompt: agent.definition.prompt,
          ...(agent.definition.tools === undefined ? {} : { tools: agent.definition.tools }),
          disallowedTools: agent.definition.disallowedTools,
          context: agent.context,
          ...(agent.file.browser === undefined ? {} : { browser: agent.file.browser }),
          secrets: Object.fromEntries(
            agent.file.secrets.map(({ name }) => [name, secretKey(projectId, agent.name, name)]),
          ),
        }),
      );
    });
    yield* write.pipe(
      Effect.mapError(
        (cause) =>
          new ContainerAgentError({
            operation: "start",
            detail: "Could not prepare the agent's folder.",
            cause,
          }),
      ),
    );
    return { containerAgent, workspace: home.out };
  });

  return ContainerAgentCatalog.of({ list, saveSecrets, provision });
});

export const layer = Layer.effect(ContainerAgentCatalog, make);
