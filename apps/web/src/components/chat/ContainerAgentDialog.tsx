import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthTerminalOperateScope,
  CONTAINER_AGENTS_DIRECTORY,
  type ContainerAgentParameter,
  type ContainerAgentSummary,
  type EnvironmentId,
  type ProjectId,
  type ThreadContainerAgent,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type ReadyAgent = Extract<ContainerAgentSummary, { status: "ready" }>;

function parameterValue(
  parameter: ContainerAgentParameter,
  answers: Readonly<Record<string, string>>,
) {
  return answers[parameter.name] ?? parameter.default ?? "";
}

function ParameterField({
  parameter,
  value,
  onChange,
}: {
  readonly parameter: ContainerAgentParameter;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{parameter.label ?? parameter.name}</Label>
      {parameter.options ? (
        <Select
          value={value === "" ? null : value}
          onValueChange={(next) => onChange(typeof next === "string" ? next : "")}
        >
          <SelectTrigger id={id}>
            <SelectValue placeholder={gt`Choose…`} />
          </SelectTrigger>
          <SelectPopup>
            {parameter.options.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <Input id={id} value={value} onChange={(event) => onChange(event.target.value)} />
      )}
      {parameter.description ? (
        <p className="text-xs text-muted-foreground">{parameter.description}</p>
      ) : null}
    </div>
  );
}

function SecretField({
  secret,
  value,
  onChange,
}: {
  readonly secret: ReadyAgent["secrets"][number];
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{secret.label ?? secret.name}</Label>
      <Input
        id={id}
        type="password"
        autoComplete="off"
        value={value}
        placeholder={secret.saved ? gt`Saved. Type to replace it.` : ""}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function AgentReview({ agent }: { readonly agent: ReadyAgent }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Alert variant="warning" size="compact">
        <AlertTitle>
          <T>Review these files before they run</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            Building the Dockerfile runs its commands on this machine's Docker with internet access.
            You are asked again whenever these files change.
          </T>
          {agent.unfilteredContext ? (
            <p>
              <T>
                There is no .dockerignore, so COPY can include secret files such as .env in the
                image.
              </T>
            </p>
          ) : null}
        </AlertDescription>
      </Alert>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs">
        {agent.reviewText}
      </pre>
    </div>
  );
}

/** Picks the container agent a new thread starts as, asks for its inputs, and gets it approved. */
export function ContainerAgentDialog({
  environmentId,
  projectId,
  current,
  onSelect,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly current: ThreadContainerAgent | null;
  readonly onSelect: (agent: ThreadContainerAgent) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const query = useEnvironmentQuery(
    filesystemEnvironment.containerAgents({ environmentId, input: { projectId } }),
  );
  const approve = useAtomCommand(filesystemEnvironment.approveContainerAgent, {
    reportFailure: false,
  });
  const saveSecrets = useAtomCommand(filesystemEnvironment.saveContainerAgentSecrets, {
    reportFailure: false,
  });
  const canApprove = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const [selectedName, setSelectedName] = useState(current?.name ?? null);
  const [answers, setAnswers] = useState<Readonly<Record<string, string>>>(
    current?.parameters ?? {},
  );
  const [secrets, setSecrets] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agents = query.data?.agents ?? [];
  const ready = agents.filter((agent): agent is ReadyAgent => agent.status === "ready");
  const broken = agents.filter((agent) => agent.status === "invalid");
  const agent = ready.find((candidate) => candidate.name === selectedName) ?? ready[0];
  const missing =
    agent?.parameters.some(
      (parameter) =>
        parameter.required !== false && parameterValue(parameter, answers).trim().length === 0,
    ) || agent?.secrets.some((secret) => !secret.saved && !secrets[secret.name]);
  const typedSecrets = Object.fromEntries(
    Object.entries(secrets).filter(([, value]) => value.length > 0),
  );
  const needsPermission =
    agent !== undefined && (!agent.approved || Object.keys(typedSecrets).length > 0);

  const submit = async () => {
    if (agent === undefined || missing || pending) return;
    setError(null);
    if (!agent.approved) {
      setPending(true);
      const result = await approve({
        environmentId,
        input: { projectId, name: agent.name, reviewText: agent.reviewText },
      });
      setPending(false);
      if (result._tag === "Failure") {
        setError(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not save the approval.`,
        );
        return;
      }
      const latest = result.value.agents.find((candidate) => candidate.name === agent.name);
      if (latest?.status !== "ready" || !latest.approved) {
        query.refresh();
        setError(gt`The agent's files changed. Review them again.`);
        return;
      }
    }
    if (Object.keys(typedSecrets).length > 0) {
      setPending(true);
      const result = await saveSecrets({
        environmentId,
        input: { projectId, name: agent.name, secrets: typedSecrets },
      });
      setPending(false);
      if (result._tag === "Failure") {
        setError(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not save the sign-in details.`,
        );
        return;
      }
    }
    onSelect({
      name: agent.name,
      parameters: Object.fromEntries(
        agent.parameters.map((parameter) => [parameter.name, parameterValue(parameter, answers)]),
      ),
      internet: agent.internet,
      localPorts: agent.localPorts,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogPopup className="max-h-[min(44rem,85dvh)] max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Start as a container agent</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The agent works inside its own container. It sees only what its Dockerfile puts there,
              and saves files for you in /out.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {query.error ? <p className="text-sm text-destructive">{query.error}</p> : null}
            {query.data !== null && agents.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  This project has no container agents yet. Add one in
                  <Var>
                    <code className="mx-1">{`${CONTAINER_AGENTS_DIRECTORY}/<name>`}</code>
                  </Var>
                  with an agent.md, a t3.json and a Dockerfile.
                </T>
              </p>
            ) : null}
            {ready.length > 0 ? (
              <RadioGroup
                aria-label={gt`Container agent`}
                value={agent?.name ?? ""}
                onValueChange={(value) => {
                  setSelectedName(String(value));
                  setAnswers({});
                  setSecrets({});
                  setError(null);
                }}
              >
                {ready.map((candidate) => (
                  <label key={candidate.name} className="flex min-w-0 items-start gap-2.5 text-sm">
                    <Radio value={candidate.name} className="mt-0.5" />
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="flex flex-wrap items-center gap-1.5 font-medium">
                        {candidate.name}
                        <Badge size="sm" variant="outline">
                          {candidate.internet ? <T>Internet</T> : <T>No internet</T>}
                        </Badge>
                        {candidate.browser ? (
                          <Badge size="sm" variant="outline">
                            <T>Browser</T>
                          </Badge>
                        ) : null}
                        {candidate.localPorts.map((port) => (
                          <Badge
                            key={port}
                            size="sm"
                            variant="outline"
                          >{`localhost:${port}`}</Badge>
                        ))}
                      </span>
                      <span className="text-xs text-muted-foreground">{candidate.description}</span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            ) : null}
            {broken.map((entry) => (
              <p key={entry.name} className="text-xs text-destructive">
                {`${entry.name}: ${entry.problem}`}
              </p>
            ))}
            {agent?.parameters.map((parameter) => (
              <ParameterField
                key={`${agent.name}:${parameter.name}`}
                parameter={parameter}
                value={parameterValue(parameter, answers)}
                onChange={(value) =>
                  setAnswers((existing) => ({ ...existing, [parameter.name]: value }))
                }
              />
            ))}
            {agent && agent.secrets.length > 0 ? (
              <fieldset className="flex flex-col gap-4">
                {agent.secrets.map((secret) => (
                  <SecretField
                    key={`${agent.name}:${secret.name}`}
                    secret={secret}
                    value={secrets[secret.name] ?? ""}
                    onChange={(value) =>
                      setSecrets((existing) => ({ ...existing, [secret.name]: value }))
                    }
                  />
                ))}
                <p className="text-xs text-muted-foreground">
                  <T>
                    Stored on this machine for this project. The browser types them; the agent only
                    knows their names.
                  </T>
                </p>
              </fieldset>
            ) : null}
            {agent && !agent.approved ? <AgentReview agent={agent} /> : null}
            {needsPermission && !canApprove ? (
              <p className="text-sm text-destructive">
                <T>
                  This connection cannot approve agents or save their sign-in details. Use one with
                  terminal access.
                </T>
              </p>
            ) : null}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={agent === undefined || missing || pending || (needsPermission && !canApprove)}
          >
            {agent && !agent.approved ? <T>Approve and use</T> : <T>Use agent</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
