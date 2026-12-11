import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppState } from "react-native";

import { isAppActive, subscribeAppActive } from "../lib/appState";
import { scopedThreadKey } from "../lib/scopedEntities";
import { backgroundSyncNative } from "../native/backgroundSync";
import { appAtomRegistry } from "../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../state/preferences";
import { environmentThreads, environmentThreadShells } from "../state/threads";
import { workspaceConnections } from "../state/workspace";
import { environmentCatalog } from "./catalog";

// Long enough for a first retry and its connection setup.
const RECONNECT_PULSE_MS = 20_000;
const THREAD_SYNC_PULSE_MS = 10_000;
const THREAD_SYNC_TIMEOUT_MS = 60_000;
// Android's dialog pauses the app, so the first screen draws before it opens.
const BATTERY_QUESTION_DELAY_MS = 3_000;

/** On unless turned off; null until preferences load. */
export const backgroundSyncEnabledAtom = Atom.make((get): boolean | null => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? preferences.value.backgroundSyncEnabled !== false
    : null;
}).pipe(Atom.withLabel("mobile:background-sync-enabled"));

const waitingToConnectAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).some(
    ({ isEnabled, connectionState }) =>
      isEnabled && (connectionState === "connecting" || connectionState === "reconnecting"),
  ),
).pipe(Atom.withLabel("mobile:background-sync-waiting-to-connect"));

interface ThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const isRunning = (status: string) =>
  status === "preparing" || status === "queued" || status === "starting" || status === "running";

type ThreadRefs = ReadonlyMap<string, ThreadRef>;

const sameThreads = (a: ThreadRefs, b: ThreadRefs) =>
  a.size === b.size && [...a.keys()].every((key) => b.has(key));

const runningThreadsAtom = Atom.make((get): ThreadRefs => {
  const running = new Map<string, ThreadRef>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    for (const thread of get(environmentThreadShells.environmentThreadsAtom(environmentId))) {
      if (!isRunning(thread.status)) continue;
      const ref = { environmentId, threadId: thread.id };
      running.set(scopedThreadKey(environmentId, thread.id), ref);
    }
  }
  return running;
}).pipe(Atom.withEquality(sameThreads), Atom.withLabel("mobile:background-sync-running-threads"));

function isSynced<E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>): boolean {
  if (AsyncResult.isFailure(result)) return true;
  if (!AsyncResult.isSuccess(result)) return false;
  const { status, data, error } = result.value;
  if (status === "deleted" || Option.isSome(error)) return true;
  return (
    status === "live" &&
    !Option.exists(data, (thread) => thread.runs.some((run) => isRunning(run.status)))
  );
}

const syncing = new Set<string>();

/** Loads a thread into the local cache, so that opening it later shows its newest messages. */
function syncThread(key: string, { environmentId, threadId }: ThreadRef) {
  if (syncing.has(key)) return;
  syncing.add(key);
  backgroundSyncNative?.pulse(THREAD_SYNC_PULSE_MS);
  const stop = () => {
    if (!syncing.delete(key)) return;
    clearTimeout(timeout);
    unsubscribe();
  };
  const timeout = setTimeout(stop, THREAD_SYNC_TIMEOUT_MS);
  const unsubscribe = appAtomRegistry.subscribe(
    environmentThreads.stateAtom(environmentId, threadId),
    (result) => {
      if (isSynced(result)) queueMicrotask(stop);
    },
    { immediate: true },
  );
}

/** Threads that stop while the app is off screen; the thread list itself is always live. */
function installFinishedThreadSync(): () => void {
  let previous: ThreadRefs = new Map();
  return appAtomRegistry.subscribe(
    runningThreadsAtom,
    (running) => {
      const finished = [...previous].filter(([key]) => !running.has(key));
      previous = running;
      if (isAppActive()) return;
      for (const [key, ref] of finished) syncThread(key, ref);
    },
    { immediate: true },
  );
}

/** Battery limits let Android pause the service; asks once to lift them. */
function askForUnrestrictedBattery() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (
    backgroundSyncNative === null ||
    !isAppActive() ||
    appAtomRegistry.get(backgroundSyncEnabledAtom) !== true ||
    !AsyncResult.isSuccess(preferences) ||
    preferences.value.backgroundSyncBatteryAsked === true
  ) {
    return;
  }
  void saveMobilePreferences.run(appAtomRegistry, { backgroundSyncBatteryAsked: true });
  if (!backgroundSyncNative.isBatteryUnrestricted()) {
    backgroundSyncNative.requestUnrestrictedBattery();
  }
}

/** Keeps server connections open while the app is off screen, through Android's service. */
export function installBackgroundSync(): () => void {
  const native = backgroundSyncNative;
  if (native === null) return () => {};
  const disposers = [
    appAtomRegistry.subscribe(
      backgroundSyncEnabledAtom,
      (enabled) => {
        if (enabled === null) return;
        native.setEnabled(enabled);
        setTimeout(askForUnrestrictedBattery, BATTERY_QUESTION_DELAY_MS);
      },
      { immediate: true },
    ),
    // Retries wait on timers, which run off screen only in a pulse.
    appAtomRegistry.subscribe(waitingToConnectAtom, (waiting) => {
      if (waiting && AppState.currentState === "background") native.pulse(RECONNECT_PULSE_MS);
    }),
    // Android refuses some starts from the background, so a service it ended starts again here.
    subscribeAppActive(() => {
      if (appAtomRegistry.get(backgroundSyncEnabledAtom) === true) native.setEnabled(true);
      setTimeout(askForUnrestrictedBattery, BATTERY_QUESTION_DELAY_MS);
    }),
    installFinishedThreadSync(),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
