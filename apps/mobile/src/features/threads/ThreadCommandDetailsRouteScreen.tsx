/* oxlint-disable t3code/no-untranslated-copy -- Self-hosted screens ship in English only. */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  buildAgentProcessTree,
  findCommandProcessNode,
  flattenProcessNodes,
  flattenRunSteps,
  formatActivityBytes,
  formatActivityCpu,
  matchProcessesToSteps,
} from "@t3tools/client-runtime/agent-processes";
import {
  BACKGROUND_COMMAND_NOTICE,
  BACKGROUND_COMMAND_REFRESH_MS,
  commandOutputStreams,
  formatCommandDuration,
} from "@t3tools/client-runtime/command-details";
import { turnItemNeedsDetailFetch } from "@t3tools/client-runtime/work-log/item-detail";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { parseShellCommand } from "@t3tools/shared/shellCommand";
import type React from "react";
import { useEffect, useRef } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { useThreadAgentActivity } from "../../state/agentActivity";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useTurnItemDetail } from "../../state/queries";
import { useTimelineVisibleTurnItems } from "../../state/use-thread-detail";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useCommandOutputStreaming } from "./thread-command-output";

type Props = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly itemId: string;
  /** The thread its processes are counted under, when not `threadId` (a subagent's command). */
  readonly processThreadId?: string;
}>;

const FOLLOW_SLACK = 24;

/** One command an agent ran: its status, steps, live cost, and full output. */
export function ThreadCommandDetailsRouteScreen(props: Props) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const insets = useSafeAreaInsets();
  const turnItems = useTimelineVisibleTurnItems(scopeThreadRef(environmentId, threadId));
  const itemId = TurnItemId.make(props.route.params.itemId);
  const loaded = turnItems.find(
    (entry) => entry.sourceItemId === itemId && entry.item.type === "command_execution",
  );
  // A process can run a command from history that is not loaded, or from a subagent's thread.
  const lookup = useEnvironmentQuery(
    loaded
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId,
          input: { threadId, itemId, revision: "live" },
        }),
  );
  const projected: OrchestrationV2ProjectedTurnItem | undefined =
    loaded ??
    (lookup.data?.item
      ? {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: itemId,
          item: lookup.data.item,
        }
      : undefined);
  const wireItem = projected?.item.type === "command_execution" ? projected.item : null;
  const detail = useTurnItemDetail(
    projected && wireItem && turnItemNeedsDetailFetch(wireItem)
      ? { environmentId, row: projected }
      : null,
  );
  const fetched = detail.data?.item;
  const item = fetched?.type === "command_execution" ? fetched : wireItem;
  const sourceThreadId = projected?.sourceThreadId ?? threadId;

  const isBackground =
    item?.output !== undefined && BACKGROUND_COMMAND_NOTICE.test(item.output ?? "");
  const background = useEnvironmentQuery(
    projected && isBackground
      ? orchestrationEnvironment.backgroundCommandOutput({
          environmentId,
          input: { threadId: sourceThreadId, itemId: projected.sourceItemId },
        })
      : null,
  );
  const refreshBackground = background.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads a file on the host that grows while the screen is open
  useEffect(() => {
    if (!isBackground) return;
    const timer = setInterval(refreshBackground, BACKGROUND_COMMAND_REFRESH_MS);
    return () => clearInterval(timer);
  }, [isBackground, refreshBackground]);

  const running = item?.status === "running" || item?.status === "pending";
  const streaming = useCommandOutputStreaming(environmentId);
  const live = useEnvironmentQuery(
    projected && running && streaming
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId,
          input: { threadId: sourceThreadId, itemId: projected.sourceItemId },
        })
      : null,
  );
  const liveText = running ? live.data?.output.text || undefined : undefined;
  const rawOutput = background.data?.text ?? liveText ?? item?.output;
  const streams = rawOutput === undefined ? null : commandOutputStreams(rawOutput);

  const activity = useThreadAgentActivity(
    environmentId,
    props.route.params.processThreadId === undefined
      ? sourceThreadId
      : ThreadId.make(props.route.params.processThreadId),
  );
  const parsed = item ? parseShellCommand(item.input) : null;
  const processNode =
    activity === null || item === null
      ? null
      : findCommandProcessNode(buildAgentProcessTree(activity.processes), itemId);
  const runningPaths = new Set(
    processNode && parsed
      ? matchProcessesToSteps(parsed.steps, flattenProcessNodes(processNode.children)).values()
      : [],
  );

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const followRef = useRef(true);

  if (item === null || parsed === null) {
    return (
      <SettingsScreen title="Command">
        <View className="p-5">
          <Text className="text-foreground-muted">
            {lookup.isPending ? "Loading…" : "This command is no longer in the thread."}
          </Text>
        </View>
      </SettingsScreen>
    );
  }

  const failed =
    item.status === "failed" ||
    item.outputIndicatesFailure === true ||
    (item.exitCode !== undefined && item.exitCode !== 0);
  const statusLabel = running
    ? "Running"
    : isBackground
      ? "Running in background"
      : item.exitCode !== undefined
        ? `Exit ${item.exitCode}`
        : failed
          ? "Failed"
          : "Done";
  const duration = formatCommandDuration(item.startedAt, item.completedAt);
  const runSteps = flattenRunSteps(parsed.steps);
  const title = item.title ?? runSteps[0]?.step.summary ?? "Command";

  return (
    <SettingsScreen title={title}>
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName="gap-4 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          followRef.current =
            contentOffset.y + layoutMeasurement.height >= contentSize.height - FOLLOW_SLACK;
        }}
        scrollEventThrottle={100}
        onContentSizeChange={() => {
          if (followRef.current && (running || isBackground)) {
            scrollRef.current?.scrollToEnd({ animated: false });
          }
        }}
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <Text
            className={
              running || isBackground
                ? "rounded-full bg-blue-500/15 px-2.5 py-0.5 text-xs text-blue-600"
                : failed
                  ? "rounded-full bg-red-500/15 px-2.5 py-0.5 text-xs text-red-600"
                  : "rounded-full bg-green-500/15 px-2.5 py-0.5 text-xs text-green-700"
            }
          >
            {statusLabel}
          </Text>
          {duration ? <Text className="text-xs text-foreground-muted">{duration}</Text> : null}
          {processNode ? (
            <Text className="text-xs text-foreground-muted">
              {formatActivityCpu(processNode.total.cpuPercent)} ·{" "}
              {formatActivityBytes(processNode.total.residentBytes)} · {processNode.total.count}{" "}
              {processNode.total.count === 1 ? "process" : "processes"}
            </Text>
          ) : null}
        </View>

        <View className="gap-1.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">Command</Text>
          <View className="rounded-xl bg-card p-3">
            <Text selectable className="font-mono text-xs leading-normal text-foreground">
              {item.input}
            </Text>
          </View>
        </View>

        {runSteps.length > 1 ? (
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">Steps</Text>
            <View className="overflow-hidden rounded-xl bg-card">
              {runSteps.map(({ path, step }) => (
                <View
                  key={path}
                  className="flex-row items-center gap-2 border-b border-border/40 px-3 py-2"
                >
                  <View className="min-w-0 flex-1">
                    <Text numberOfLines={1} className="text-sm text-foreground">
                      {step.summary ?? step.program}
                    </Text>
                    <Text numberOfLines={1} className="font-mono text-2xs text-foreground-muted">
                      {step.raw}
                    </Text>
                  </View>
                  {runningPaths.has(path) ? (
                    <Text className="text-2xs text-blue-600">running</Text>
                  ) : null}
                </View>
              ))}
            </View>
          </View>
        ) : null}

        <View className="gap-1.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            Output{isBackground ? " · background task" : running ? " · live" : ""}
          </Text>
          <View className="rounded-xl bg-card p-3">
            {streams === null ||
            (streams.stdout.length === 0 && streams.stderr.trim().length === 0) ? (
              <Text className="text-xs text-foreground-muted">
                {running ? "Waiting for output…" : "No output."}
              </Text>
            ) : (
              <>
                {streams.stdout.length > 0 ? (
                  <Text selectable className="font-mono text-2xs leading-normal text-foreground">
                    {streams.stdout}
                  </Text>
                ) : null}
                {streams.stderr.trim().length > 0 ? (
                  <>
                    <Text className="mt-2 text-2xs font-t3-medium text-red-600">stderr</Text>
                    <Text selectable className="font-mono text-2xs leading-normal text-red-600">
                      {streams.stderr}
                    </Text>
                  </>
                ) : null}
              </>
            )}
          </View>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
