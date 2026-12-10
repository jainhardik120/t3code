import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Self-hosted push: a device registers its native token with the server it is paired to. Kept apart
// from the relay contract so this path needs no T3 Connect account.
export const PushDevicePlatform = Schema.Literals(["ios", "android"]);
export type PushDevicePlatform = typeof PushDevicePlatform.Type;

// Per-category notification toggles. Mirrors the relay's preference shape but
// without the iOS Live Activity flag, which is not part of the self-hosted
// push path.
export const PushNotificationPreferences = Schema.Struct({
  notificationsEnabled: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
  /** The install has home-screen widgets and refreshes them on a silent push. */
  refreshWidgets: Schema.optionalKey(Schema.Boolean),
});
export type PushNotificationPreferences = typeof PushNotificationPreferences.Type;

export const PushRegisterTokenInput = Schema.Struct({
  // Stable per-install identifier so the same device updates its row instead
  // of accumulating one per token rotation.
  deviceId: TrimmedNonEmptyString,
  platform: PushDevicePlatform,
  // FCM registration token (Android) or APNs device token (iOS).
  token: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
  appVersion: Schema.optional(TrimmedNonEmptyString),
  preferences: PushNotificationPreferences,
});
export type PushRegisterTokenInput = typeof PushRegisterTokenInput.Type;

export const PushRegisterTokenResult = Schema.Struct({
  registered: Schema.Boolean,
});
export type PushRegisterTokenResult = typeof PushRegisterTokenResult.Type;

export const PushUnregisterTokenInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
});
export type PushUnregisterTokenInput = typeof PushUnregisterTokenInput.Type;

export const PushUnregisterTokenResult = Schema.Struct({
  unregistered: Schema.Boolean,
});
export type PushUnregisterTokenResult = typeof PushUnregisterTokenResult.Type;

export const PushIssueWidgetTokenInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
});
export type PushIssueWidgetTokenInput = typeof PushIssueWidgetTokenInput.Type;

/** A read-only credential for one install's home-screen widgets, which run without the app. */
export const PushIssueWidgetTokenResult = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.DateTimeUtc,
});
export type PushIssueWidgetTokenResult = typeof PushIssueWidgetTokenResult.Type;

export class PushRegistrationError extends Schema.TaggedError<PushRegistrationError>()(
  "PushRegistrationError",
  {
    message: Schema.String,
  },
) {}
