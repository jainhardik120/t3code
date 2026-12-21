import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const StoredLogin = Schema.Struct({
  claudeAiOauth: Schema.Struct({
    accessToken: Schema.String,
    expiresAt: Schema.Number,
    subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    rateLimitTier: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});
const decodeStoredLogin = Schema.decodeEffect(Schema.fromJsonString(StoredLogin));
const ContainerLogin = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.Struct({
      ...StoredLogin.fields.claudeAiOauth.fields,
      scopes: Schema.Array(Schema.String),
    }),
  }),
);
const encodeContainerLogin = Schema.encodeEffect(ContainerLogin);

/** Claude renews a login this close to its expiry, on its next request. */
export const LOGIN_RENEWAL_WINDOW_MS = 5 * 60 * 1_000;

export interface ContainerLogin {
  readonly contents: string;
  readonly expiresAt: number;
}

/**
 * The host's Claude login, cut down for a container. The refresh token stays behind: a container
 * that used it would sign the host out. Only the inference scope is named, because a login with
 * account scopes makes Claude load the account's connectors and synced skills.
 */
export const readContainerLogin = Effect.fn("claudeLogin.readContainerLogin")(function* (
  credentialsFile: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const stored = yield* fileSystem
    .readFileString(credentialsFile)
    .pipe(Effect.flatMap(decodeStoredLogin));
  return {
    contents: yield* encodeContainerLogin({
      claudeAiOauth: { ...stored.claudeAiOauth, scopes: ["user:inference"] },
    }),
    expiresAt: stored.claudeAiOauth.expiresAt,
  } satisfies ContainerLogin;
});
