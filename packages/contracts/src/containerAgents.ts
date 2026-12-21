import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CONTAINER_AGENTS_DIRECTORY = ".t3/agents";

export const ContainerAgentName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);
export type ContainerAgentName = typeof ContainerAgentName.Type;

const PARAMETER_VALUE_MAX_LENGTH = 1_000;

/** One question asked when the agent starts. The answer reaches the Dockerfile as a build argument. */
export const ContainerAgentParameter = Schema.Struct({
  /** The Dockerfile `ARG` that receives the answer. */
  name: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  /** Limits the answer to these values. */
  options: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(PARAMETER_VALUE_MAX_LENGTH))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(200),
    ),
  ),
  default: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(PARAMETER_VALUE_MAX_LENGTH))),
  /** An empty answer is refused unless this is false. */
  required: Schema.optionalKey(Schema.Boolean),
});
export type ContainerAgentParameter = typeof ContainerAgentParameter.Type;

/** A sign-in detail the browser types without the agent ever seeing it. */
export const ContainerAgentSecret = Schema.Struct({
  /** What the agent calls it. */
  name: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
});
export type ContainerAgentSecret = typeof ContainerAgentSecret.Type;

const ContainerAgentViewport = Schema.Struct({
  width: Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 2_560 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 480, maximum: 1_600 })),
});

const LocalPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

/** `.t3/agents/<name>/t3.json`. */
export const ContainerAgentFile = Schema.Struct({
  environment: Schema.Struct({
    /** Relative to the agent's folder. */
    dockerfile: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("Dockerfile"))),
    /** Docker build context, relative to the project root. */
    context: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("."))),
  }),
  network: Schema.Struct({
    internet: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Ports of this machine's localhost that the agent reaches as its own localhost. */
    localPorts: Schema.Array(LocalPort)
      .check(Schema.isMaxLength(20))
      .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  parameters: Schema.Array(ContainerAgentParameter)
    .check(Schema.isMaxLength(20))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Gives the agent a browser on the same network. */
  browser: Schema.optionalKey(
    Schema.Struct({
      viewport: ContainerAgentViewport.pipe(
        Schema.withDecodingDefault(Effect.succeed({ width: 1_440, height: 900 })),
      ),
    }),
  ),
  /** Typed into pages by the browser, so they need `browser`. */
  secrets: Schema.Array(ContainerAgentSecret)
    .check(Schema.isMaxLength(20))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ContainerAgentFile = typeof ContainerAgentFile.Type;

const ParameterValues = Schema.Record(
  Schema.String,
  Schema.String.check(Schema.isMaxLength(PARAMETER_VALUE_MAX_LENGTH)),
);

/** What a client asks for when it starts a thread with a container agent. */
export const ContainerAgentSelection = Schema.Struct({
  name: ContainerAgentName,
  parameters: ParameterValues,
});
export type ContainerAgentSelection = typeof ContainerAgentSelection.Type;

/**
 * The container agent a thread runs as, fixed when the thread starts. A thread that carries this
 * never runs its agent on the host.
 */
export const ThreadContainerAgent = Schema.Struct({
  name: Schema.String,
  parameters: Schema.Record(Schema.String, Schema.String),
  internet: Schema.Boolean,
  localPorts: Schema.Array(Schema.Int),
});
export type ThreadContainerAgent = typeof ThreadContainerAgent.Type;

export const ContainerAgentSummary = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    name: ContainerAgentName,
    description: Schema.String,
    internet: Schema.Boolean,
    localPorts: Schema.Array(Schema.Int),
    parameters: Schema.Array(ContainerAgentParameter),
    browser: Schema.Boolean,
    /** The sign-in details it types, and whether each is stored. Never a value. */
    secrets: Schema.Array(Schema.Struct({ ...ContainerAgentSecret.fields, saved: Schema.Boolean })),
    /** Whether a person approved exactly `reviewText` for this project. */
    approved: Schema.Boolean,
    /** The agent's files as they are now: what an approval covers. */
    reviewText: Schema.String,
    /** True when the build context has no `.dockerignore`, so `COPY . .` can take in secrets. */
    unfilteredContext: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("invalid"),
    name: Schema.String,
    problem: Schema.String,
  }),
]);
export type ContainerAgentSummary = typeof ContainerAgentSummary.Type;

export const ContainerAgentsListInput = Schema.Struct({ projectId: ProjectId });
export type ContainerAgentsListInput = typeof ContainerAgentsListInput.Type;

export const ContainerAgentsListResult = Schema.Struct({
  agents: Schema.Array(ContainerAgentSummary),
});
export type ContainerAgentsListResult = typeof ContainerAgentsListResult.Type;

export const ContainerAgentsApproveInput = Schema.Struct({
  projectId: ProjectId,
  name: ContainerAgentName,
  /** The text the person was shown, so files that changed since are not approved unseen. Null withdraws. */
  reviewText: Schema.NullOr(Schema.String.check(Schema.isMaxLength(400_000))),
});
export type ContainerAgentsApproveInput = typeof ContainerAgentsApproveInput.Type;

export const ContainerAgentsSaveSecretsInput = Schema.Struct({
  projectId: ProjectId,
  name: ContainerAgentName,
  /** By secret name. Null forgets one; a name left out keeps what is stored. */
  secrets: Schema.Record(
    Schema.String,
    Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(4_096))),
  ),
});
export type ContainerAgentsSaveSecretsInput = typeof ContainerAgentsSaveSecretsInput.Type;

export class ContainerAgentError extends Schema.TaggedError<ContainerAgentError>()(
  "ContainerAgentError",
  {
    operation: Schema.Literals(["read", "start", "build", "run", "remove"]),
    /** Written for the person starting the agent. */
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
