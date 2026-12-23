import type { EnvironmentId, OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import {
  type AgentProcessCommandItem,
  buildAgentProcessTree,
  findCommandProcessNode,
} from "@t3tools/client-runtime/agent-processes";
import { useEffect } from "react";

import { useThreadAgentActivity } from "../../state/agentActivity";
import { useTurnItemDetail } from "../../state/queries";
import { CommandDetailsDialog } from "./CommandDetailsDialog";

/**
 * Opens a process's command by id. The open thread may not hold the item: it can sit in older
 * history that is not loaded, or in a subagent's thread.
 */
export function ProcessCommandDialog(props: {
  readonly commandItem: AgentProcessCommandItem;
  readonly environmentId: EnvironmentId;
  /** The thread the process is listed under. */
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | undefined;
  readonly onClose: () => void;
}) {
  const { threadId: sourceThreadId, itemId: sourceItemId } = props.commandItem;
  const detail = useTurnItemDetail({
    environmentId: props.environmentId,
    threadId: sourceThreadId,
    itemId: sourceItemId,
    revision: "live",
  });
  const item = detail.data?.item;
  const activity = useThreadAgentActivity(props.environmentId, props.threadId);
  const alive =
    activity !== null &&
    findCommandProcessNode(buildAgentProcessTree(activity.processes), sourceItemId) !== null;
  const settled = item != null && item.status !== "running" && item.status !== "pending";
  const refresh = detail.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fetched item is a snapshot; re-reads it from the server once its process exits
  useEffect(() => {
    if (!alive && !settled) refresh();
  }, [alive, settled, refresh]);

  if (item?.type !== "command_execution") return null;
  const projectedItem: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId,
    sourceItemId,
    item,
  };
  return (
    <CommandDetailsDialog
      projectedItem={projectedItem}
      environmentId={props.environmentId}
      processThreadId={props.threadId}
      workspaceRoot={props.workspaceRoot}
      onClose={props.onClose}
    />
  );
}
