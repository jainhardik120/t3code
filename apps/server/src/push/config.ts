// Secret holding a Google service-account JSON (with FCM enabled) used to mint
// OAuth2 access tokens for the FCM HTTP v1 API. Stored in the server secret
// store; absence disables self-hosted push. Set it with `t3 push set-fcm-credentials`.
export const FCM_SERVICE_ACCOUNT_SECRET = "push-fcm-service-account";

// Must match the heads-up channel the mobile app creates. Not "agent-activity": upstream's app
// creates that id as a silent channel.
export const PUSH_ANDROID_CHANNEL_ID = "agent-alerts";

/** `t3_kind` of the silent push that asks an install to refresh its home-screen widgets. */
export const WIDGET_REFRESH_PUSH_KIND = "widget_refresh";
