import type { ThreadContainerAgent } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ContainerIcon, GlobeIcon, GlobeLockIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerSurface } from "./ComposerSurface";

/** Stands where the workspace and permission choices are, since a container replaces both. */
export function ContainerAgentStrip({
  agent,
  onChange,
  onRemove,
}: {
  readonly agent: ThreadContainerAgent;
  /** Absent once the thread has started, which fixes its agent. */
  readonly onChange?: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const inputs = Object.entries(agent.parameters).filter(([, value]) => value.length > 0);
  const name = (
    <>
      <ContainerIcon aria-hidden="true" />
      <span className="truncate">{agent.name}</span>
    </>
  );
  return (
    <ComposerSurface.ContextStrip>
      {onChange ? (
        <Button size="xs" variant="ghost" onClick={onChange}>
          {name}
        </Button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 px-2 text-xs text-muted-foreground [&_svg]:size-3.5">
          {name}
        </span>
      )}
      {onRemove ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Start without the container agent`}
          onClick={onRemove}
        >
          <XIcon />
        </Button>
      ) : null}
      <span className="min-w-0 truncate text-xs text-muted-foreground">
        {inputs.map(([key, value]) => `${key}=${value}`).join(" · ")}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-2 px-2 text-xs text-muted-foreground">
        {agent.localPorts.map((port) => (
          <span key={port}>{`:${port}`}</span>
        ))}
        <SharedTooltipTrigger
          render={<span className="inline-flex" />}
          label={
            agent.internet ? gt`Public internet allowed` : gt`No internet, only the model's own API`
          }
        >
          {agent.internet ? (
            <GlobeIcon className="size-3.5" />
          ) : (
            <GlobeLockIcon className="size-3.5" />
          )}
        </SharedTooltipTrigger>
      </span>
    </ComposerSurface.ContextStrip>
  );
}
