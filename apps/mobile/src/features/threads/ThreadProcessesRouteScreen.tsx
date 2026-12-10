/* oxlint-disable t3code/no-untranslated-copy -- Self-hosted screens ship in English only. */
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  agentProcessLabel,
  agentShellCommand,
  type AgentProcessNode,
  buildAgentProcessTree,
  formatActivityBytes,
  formatActivityCpu,
  formatSessionRelease,
  isAgentGuardProcess,
} from "@t3tools/client-runtime/agent-processes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AgentActivityProcess,
  EnvironmentId,
  type ServerProcessSignal,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useThreadAgentActivity } from "../../state/agentActivity";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadVisibleTurnItems } from "../../state/use-thread-detail";
import { SettingsScreen } from "../settings/components/SettingsScreen";

type Props = StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>;

const processKey = (process: AgentActivityProcess) => `${process.pid}:${process.startTimeMs}`;
const DEFAULT_EXPANDED_DEPTH = 1;

/** The agent's live process tree for a thread: what it costs, what each command is, and a way to stop it. */
export function ThreadProcessesRouteScreen(props: Props) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const activity = useThreadAgentActivity(environmentId, threadId);
  const turnItems = useThreadVisibleTurnItems({ environmentId, threadId });
  const canSignal = useAtomValue(serverEnvironment.signalProcess.permissionAtom(environmentId));
  const signalProcess = useAtomCommand(serverEnvironment.signalProcess, {
    label: "agent process signal",
  });
  const canForceStop = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(environmentId),
  );
  const forceStop = useAtomCommand(orchestrationEnvironment.forceStopThread, {
    label: "agent force stop",
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );

  const commandItemIdByInput = new Map<string, string>();
  for (const entry of turnItems) {
    if (entry.item.type === "command_execution") {
      commandItemIdByInput.set(entry.item.input.trim(), entry.sourceItemId);
    }
  }
  const commandItemIdFor = (process: AgentActivityProcess) => {
    const command = agentShellCommand(process);
    return command === null ? undefined : commandItemIdByInput.get(command.trim());
  };

  const signal = async (process: AgentActivityProcess, signalName: ServerProcessSignal) => {
    setBusyKey(processKey(process));
    const result = await signalProcess({
      environmentId,
      input: { pid: process.pid, startTimeMs: process.startTimeMs, signal: signalName },
    });
    setBusyKey(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      Dialog.alert("Could not stop the process", error instanceof Error ? error.message : "");
      return;
    }
    if (!result.value.signaled && Option.isSome(result.value.message)) {
      Dialog.alert(result.value.message.value);
    }
  };

  const confirmSignal = (process: AgentActivityProcess) =>
    Dialog.alert(`pid ${process.pid}`, agentProcessLabel(process), [
      { text: "Interrupt", onPress: () => void signal(process, "SIGINT") },
      { text: "Kill", style: "destructive", onPress: () => void signal(process, "SIGKILL") },
      { text: "Cancel", style: "cancel" },
    ]);

  const confirmForceStop = () =>
    Dialog.alert(
      "Stop the agent?",
      "Stops the agent and every process it started. The thread resumes on your next message.",
      [
        {
          text: "Stop",
          style: "destructive",
          onPress: () => void forceStop({ environmentId, input: { threadId } }),
        },
        { text: "Cancel", style: "cancel" },
      ],
    );

  const rows: Array<{ node: AgentProcessNode; depth: number; expanded: boolean }> = [];
  const walk = (nodes: ReadonlyArray<AgentProcessNode>, depth: number) => {
    for (const node of nodes) {
      const expanded =
        expandedOverrides.get(processKey(node.process)) ?? depth < DEFAULT_EXPANDED_DEPTH;
      rows.push({ node, depth, expanded });
      if (expanded) walk(node.children, depth + 1);
    }
  };
  if (activity !== null) walk(buildAgentProcessTree(activity.processes), 0);
  const release = activity === null ? null : formatSessionRelease(activity, activity.readAtMs);
  const status = activity?.runStatus != null ? "running" : (release ?? "idle");

  return (
    <SettingsScreen title="Agent processes">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-3 px-4 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {activity === null || activity.processes.length === 0 ? (
          <Text className="text-foreground-muted">No agent processes are running.</Text>
        ) : (
          <>
            <View className="flex-row items-center gap-3">
              <View className="min-w-0 flex-1">
                <Text className="font-t3-medium text-foreground">
                  {formatActivityBytes(activity.usage.residentBytes)} ·{" "}
                  {formatActivityCpu(activity.usage.cpuPercent)}
                </Text>
                <Text className="text-sm text-foreground-muted">
                  {activity.usage.processCount}{" "}
                  {activity.usage.processCount === 1 ? "process" : "processes"} · {status}
                </Text>
              </View>
              {canForceStop ? (
                <IconButton
                  accessibilityLabel="Stop the agent and its processes"
                  icon="stop.fill"
                  variant="danger"
                  onPress={confirmForceStop}
                />
              ) : null}
            </View>
            <View className="overflow-hidden rounded-2xl bg-card">
              {rows.map(({ node, depth, expanded }) => {
                const { process } = node;
                const key = processKey(process);
                const guard = isAgentGuardProcess(process);
                const hasChildren = node.children.length > 0;
                const commandItemId = commandItemIdFor(process);
                const usage =
                  hasChildren && !expanded
                    ? `${formatActivityCpu(node.total.cpuPercent)} · ${formatActivityBytes(node.total.residentBytes)} · ${node.total.count} processes`
                    : `${formatActivityCpu(process.cpuPercent)} · ${formatActivityBytes(process.residentBytes)} · pid ${process.pid}`;
                return (
                  <View
                    key={key}
                    className="flex-row items-center border-b border-border/40 py-2 pe-2"
                    style={{ paddingLeft: 12 + Math.min(depth, 6) * 14 }}
                  >
                    <Pressable
                      className="min-w-0 flex-1 flex-row items-center gap-2"
                      accessibilityRole="button"
                      onPress={() => {
                        if (commandItemId !== undefined) {
                          navigation.navigate("ThreadCommandDetails", {
                            environmentId: String(environmentId),
                            threadId: String(threadId),
                            itemId: commandItemId,
                          });
                        } else if (hasChildren) {
                          setExpandedOverrides((current) => new Map(current).set(key, !expanded));
                        }
                      }}
                      onLongPress={
                        hasChildren
                          ? () =>
                              setExpandedOverrides((current) =>
                                new Map(current).set(key, !expanded),
                              )
                          : undefined
                      }
                    >
                      <SymbolView
                        name={hasChildren ? (expanded ? "chevron.down" : "chevron.right") : "cpu"}
                        size={14}
                        tintColor="gray"
                      />
                      <View className="min-w-0 flex-1">
                        <Text
                          numberOfLines={2}
                          className={
                            guard
                              ? "text-sm text-foreground-muted"
                              : "font-mono text-sm text-foreground"
                          }
                        >
                          {agentProcessLabel(process)}
                        </Text>
                        <Text numberOfLines={1} className="text-xs text-foreground-muted">
                          {usage}
                          {guard ? " · stops the agent if T3 exits" : ""}
                          {commandItemId !== undefined ? " · tap for details" : ""}
                        </Text>
                      </View>
                    </Pressable>
                    {canSignal && !guard ? (
                      <IconButton
                        accessibilityLabel={`Stop pid ${process.pid}`}
                        icon="xmark"
                        disabled={busyKey !== null}
                        onPress={() => confirmSignal(process)}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
            <Text className="text-xs text-foreground-muted">
              Tap a command to see its output. Long-press a process to show or hide its children.
            </Text>
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
