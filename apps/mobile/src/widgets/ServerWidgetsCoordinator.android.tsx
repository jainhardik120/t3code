import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { useEffect, useEffectEvent } from "react";

import { environmentCatalog } from "../connection/catalog";
import { subscribeAppState } from "../lib/appState";
import { loadOrCreateAgentAwarenessDeviceId } from "../persistence/imperative";
import { pushEnvironment } from "../state/push";
import { environmentSession } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { workspaceConnections } from "../state/workspace";

interface ServerWidgetsNativeModule {
  needsServer(id: string, baseUrl: string): boolean;
  saveServer(
    scheme: string,
    id: string,
    label: string,
    baseUrl: string,
    token: string,
    expiresAtMs: number,
  ): void;
  retainServers(ids: ReadonlyArray<string>): void;
  refresh(): void;
}

const native = requireOptionalNativeModule<ServerWidgetsNativeModule>("T3ServerWidgets");

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

const widgetServersAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const connected = get(workspaceConnections.environmentsAtom).flatMap((environment) => {
    if (environment.connectionState !== "connected") return [];
    const id = environment.environmentId;
    const prepared = Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    return prepared === null ? [] : [{ id, label: prepared.label, baseUrl: prepared.httpBaseUrl }];
  });
  const ids = [...catalog.entries].flatMap(([id, entry]) => (entry.enabled ? [id] : []));
  return { ready: catalog.isReady, ids, connected };
}).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));

/** Gives the home-screen widgets their own sign-in to each server, and refreshes them. */
export function ServerWidgetsCoordinator() {
  const servers = useAtomValue(widgetServersAtom);
  const issueWidgetToken = useAtomCommand(pushEnvironment.issueWidgetToken, {
    reportFailure: false,
  });

  const signIn = useEffectEvent(async () => {
    if (native === null) return;
    const lacking = servers.connected.filter(({ id, baseUrl }) => native.needsServer(id, baseUrl));
    if (lacking.length === 0) return;
    const deviceId = await loadOrCreateAgentAwarenessDeviceId();
    for (const { id, label, baseUrl } of lacking) {
      const result = await issueWidgetToken({ environmentId: id, input: { deviceId } });
      if (!AsyncResult.isSuccess(result)) continue;
      const { token, expiresAt } = result.value;
      native.saveServer(appScheme(), id, label, baseUrl, token, DateTime.toEpochMillis(expiresAt));
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the connected servers to the native home-screen widgets
  useEffect(() => {
    if (native === null || !servers.ready) return;
    native.retainServers(servers.ids);
    void signIn();
  }, [servers]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the native home-screen widgets when the app opens or leaves the screen
  useEffect(() => {
    if (native === null) return;
    native.refresh();
    return subscribeAppState(() => {
      native.refresh();
      void signIn();
    });
  }, []);
  return null;
}
