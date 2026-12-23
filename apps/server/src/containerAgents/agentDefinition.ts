import type { ContainerAgentParameter } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

const FRONTMATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const ToolList = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const Frontmatter = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(ToolList),
  disallowedTools: Schema.optionalKey(ToolList),
});
const decodeFrontmatter = Schema.decodeUnknownSync(Frontmatter);

export interface AgentDefinition {
  readonly description: string;
  readonly prompt: string;
  /** Undefined offers every tool the provider has. */
  readonly tools: ReadonlyArray<string> | undefined;
  readonly disallowedTools: ReadonlyArray<string>;
}

// `Bash(git log, git diff)` holds commas of its own.
const toolNames = (value: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  (typeof value === "string" ? value.split(/,(?![^(]*\))/) : value)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

/** Reads a subagent file: YAML frontmatter, then the prompt. Throws when the YAML is not usable. */
export function parseAgentDefinition(contents: string): AgentDefinition {
  const match = FRONTMATTER.exec(contents);
  if (match === null) throw new Error("agent.md has no frontmatter.");
  const frontmatter = decodeFrontmatter(parseYaml(match[1] ?? "") ?? {});
  return {
    description: frontmatter.description ?? "",
    prompt: contents.slice(match[0].length).trim(),
    tools: frontmatter.tools === undefined ? undefined : toolNames(frontmatter.tools),
    disallowedTools: toolNames(frontmatter.disallowedTools ?? []),
  };
}

export type ResolvedParameters =
  | { readonly ok: true; readonly values: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly problem: string };

/** Fills in defaults and refuses answers the agent did not ask for or does not allow. */
export function resolveAgentParameters(
  parameters: ReadonlyArray<ContainerAgentParameter>,
  given: Readonly<Record<string, string>>,
): ResolvedParameters {
  const known = new Set(parameters.map((parameter) => parameter.name));
  const unknown = Object.keys(given).find((name) => !known.has(name));
  if (unknown !== undefined) return { ok: false, problem: `This agent has no input "${unknown}".` };
  const values: Record<string, string> = {};
  for (const parameter of parameters) {
    const label = parameter.label ?? parameter.name;
    const value = given[parameter.name] ?? parameter.default ?? "";
    if (value.trim().length === 0) {
      if (parameter.required !== false) return { ok: false, problem: `"${label}" needs a value.` };
    } else if (parameter.options !== undefined && !parameter.options.includes(value)) {
      return { ok: false, problem: `"${label}" does not allow that value.` };
    }
    values[parameter.name] = value;
  }
  return { ok: true, values };
}
