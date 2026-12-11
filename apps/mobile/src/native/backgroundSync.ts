import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface BackgroundSyncModule {
  setEnabled(enabled: boolean): void;
  isRunning(): boolean;
  pulse(durationMs: number): void;
  isBatteryUnrestricted(): boolean;
  requestUnrestrictedBattery(): void;
}

/** Android's foreground service; null on iOS and in builds without it. */
export const backgroundSyncNative =
  Platform.OS === "android"
    ? requireOptionalNativeModule<BackgroundSyncModule>("T3BackgroundSync")
    : null;

/** Must match TASK in BackgroundSyncService.kt. */
export const BACKGROUND_SYNC_TASK = "T3BackgroundSync";
