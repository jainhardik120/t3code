/* oxlint-disable t3code/no-untranslated-copy -- Self-hosted screens ship in English only. */
import { useAtomValue } from "@effect/atom-react";
import {
  AuthPreviewOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  PORT_FORWARD_FRAME_PATH,
  parsePortForwardTemplate,
  portForwardAuthUrl,
  resolvePortForwardAddress,
} from "@t3tools/shared/portForward";
import * as Option from "effect/Option";
import { useRef, useState } from "react";
import { View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppTextInput, AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useHardwareBack } from "../../lib/backHandler";
import { useEnvironments } from "../../state/environments";
import { issuePortForwardTicket } from "../../state/portForward";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";

function readLocationMessage(data: string): string | null {
  try {
    const message: unknown = JSON.parse(data);
    return typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "t3-port:location" &&
      "url" in message &&
      typeof message.url === "string"
      ? message.url
      : null;
  } catch {
    return null;
  }
}

/** Forwarded ports open in a frame on the T3 origin; they refuse to load anywhere else. */
export function PortsScreen() {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry) =>
      parsePortForwardTemplate(entry.serverConfig?.settings.portForwardUrlTemplate ?? "") !== null,
  );
  return (
    <SettingsScreen title="Ports" workspaceRoot>
      {environment ? (
        <Ports environmentId={environment.environmentId} />
      ) : (
        <View className="p-5">
          <Text className="text-foreground-muted">
            Set the forwarded address pattern under Ports in T3 Code on the web, then forward ports
            here.
          </Text>
        </View>
      )}
    </SettingsScreen>
  );
}

function Ports(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const insets = useSafeAreaInsets();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "port forwarding update",
    reportFailure: true,
  });
  const template = parsePortForwardTemplate(settings?.portForwardUrlTemplate ?? "");
  const forwardedPorts = settings?.forwardedPorts ?? [];
  const [address, setAddress] = useState("");
  const [frame, setFrame] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const webView = useRef<WebView<object>>(null);
  const canGoBack = useRef(false);
  useHardwareBack(frame !== null, () => {
    if (canGoBack.current) webView.current?.goBack();
    else setFrame(null);
    return true;
  });

  const setForwarded = (port: number, forwarded: boolean) =>
    updateSettings({
      environmentId,
      input: {
        patch: {
          forwardedPorts: forwarded
            ? [...new Set([...forwardedPorts, port])].sort((a, b) => a - b)
            : forwardedPorts.filter((value) => value !== port),
        },
      },
    });

  const openAddress = async (input: string) => {
    if (template === null || prepared === null) return;
    const target = resolvePortForwardAddress(template, input);
    if (target === null) {
      Dialog.alert("Not a localhost address", "Enter a port or a URL such as localhost:3000/path.");
      return;
    }
    if (!forwardedPorts.includes(target.port)) {
      if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
        Dialog.alert(
          `localhost:${target.port} is not forwarded`,
          "This connection cannot forward ports.",
        );
        return;
      }
      const result = await setForwarded(target.port, true);
      if (result._tag === "Failure") return;
    }
    const ticket = await issuePortForwardTicket(environmentId);
    if (ticket === null) {
      Dialog.alert(
        "Could not sign in to the forwarded port",
        "Check the connection and try again.",
      );
      return;
    }
    // Pages call their other ports too; each forwarded origin needs its own cookie.
    await Promise.all(
      forwardedPorts
        .filter((port) => port !== target.port)
        .map((port) => fetch(portForwardAuthUrl(template, port, ticket)).catch(() => undefined)),
    );
    const src = portForwardAuthUrl(template, target.port, ticket, target.path);
    setAddress(`http://localhost:${target.port}${target.path}`);
    setFrame(
      `${prepared.httpBaseUrl.replace(/\/$/, "")}${PORT_FORWARD_FRAME_PATH}?${new URLSearchParams({ src })}`,
    );
  };

  const open = (input: string) => {
    setOpening(true);
    void openAddress(input).finally(() => setOpening(false));
  };

  const onMessage = (event: WebViewMessageEvent) => {
    const url = readLocationMessage(event.nativeEvent.data);
    if (url !== null) setAddress(url);
  };

  const addressBar = (
    <View className="flex-row items-center gap-2 px-4 py-2">
      <AppTextInput
        accessibilityLabel="Address"
        className="min-h-11 min-w-0 flex-1 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
        placeholder="localhost:3000/ or a port"
        value={address}
        onChangeText={setAddress}
        onSubmitEditing={() => open(address)}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        returnKeyType="go"
        editable={!opening && readEnvironmentScope(environmentId, AuthPreviewOperateScope)}
      />
      {frame === null ? (
        <Button label="Open" tone="secondary" onPress={() => open(address)} />
      ) : (
        <Button label="Done" tone="secondary" onPress={() => setFrame(null)} />
      )}
    </View>
  );

  if (frame !== null) {
    return (
      <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
        {addressBar}
        <WebView
          ref={webView}
          source={{ uri: frame }}
          onNavigationStateChange={(state) => {
            canGoBack.current = state.canGoBack;
          }}
          className="flex-1"
          onMessage={onMessage}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          allowsBackForwardNavigationGestures
          setSupportMultipleWindows={false}
        />
      </View>
    );
  }

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerClassName="gap-6 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      {addressBar}
      <SettingsSection title="Forwarded">
        {forwardedPorts.length === 0 ? (
          <View className="p-4">
            <Text className="text-foreground-muted">
              Open a port above to forward it. Forwarded ports load only inside T3 Code.
            </Text>
          </View>
        ) : (
          forwardedPorts.map((port) => (
            <View key={port}>
              <ListActionRow
                icon="globe"
                label={`Open localhost:${port}`}
                loading={opening}
                onPress={() => open(String(port))}
              />
              <ListToggleRow
                label="Forwarded"
                value
                onValueChange={(value) => void setForwarded(port, value)}
              />
            </View>
          ))
        )}
      </SettingsSection>
    </ScrollView>
  );
}
