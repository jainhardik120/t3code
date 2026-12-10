import type { EnvironmentId } from "@t3tools/contracts";
import { Platform, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentHostUsage } from "../../state/agentActivity";
import { useEnvironments } from "../../state/environments";

/**
 * Whole-machine CPU and memory per connected server, so a busy host shows before threads slow.
 * Android only: the iOS list scrolls under its bar, which leaves no room between them.
 */
export function ServerUsageLines() {
  return Platform.OS === "android" ? <ConnectedServerUsageLines /> : null;
}

function ConnectedServerUsageLines() {
  const { environments } = useEnvironments();
  const connected = environments.filter((environment) => environment.serverConfig != null);
  if (connected.length === 0) return null;
  return (
    <View className="gap-0.5 bg-header px-4 pb-1">
      {connected.map((environment) => (
        <ServerUsageLine
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={connected.length > 1 ? environment.label : null}
        />
      ))}
    </View>
  );
}

function ServerUsageLine(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const usage = useEnvironmentHostUsage(props.environmentId);
  if (usage === null) return null;
  return (
    <View className="flex-row items-start gap-1.5">
      <View className="pt-0.5">
        <SymbolView name="cpu" size={11} tintColorClassName="accent-icon-muted" />
      </View>
      <Text numberOfLines={2} className="font-mono text-xs tabular-nums text-foreground-muted">
        {props.label ? `${props.label} · ` : ""}
        {usage}
      </Text>
    </View>
  );
}
