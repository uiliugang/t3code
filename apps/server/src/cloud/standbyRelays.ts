import { RelayEnvironmentConfigRequest } from "@t3tools/contracts/relay";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  decodeRuntimeConfig,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

type Secrets = ServerSecretStore.ServerSecretStore["Service"];
const standbySecret = "cloud-standby-relays";
const journalSecret = "cloud-relay-switch";
const bytes = (value: string) => new TextEncoder().encode(value);
const read = (secrets: Secrets, name: string) =>
  secrets
    .get(name)
    .pipe(
      Effect.map(
        Option.match({ onNone: () => null, onSome: (value) => new TextDecoder().decode(value) }),
      ),
    );
const StandbyRelay = Schema.Struct({
  config: RelayEnvironmentConfigRequest,
  status: Schema.Literals(["standby", "paused", "retrying", "revoked"]),
  publishAgentActivity: Schema.Boolean,
  holdWebhooksWhileOffline: Schema.optional(Schema.Boolean),
});
export type StandbyRelay = typeof StandbyRelay.Type;
const standbySchema = Schema.Array(StandbyRelay);
const journalSchema = Schema.Struct({
  active: StandbyRelay,
  confirmed: Schema.NullOr(Schema.String),
  standby: standbySchema,
});
const readJson = Effect.fn("cloud.readRelaySecret", { attributes: routineSpan })(function* <A>(
  secrets: Secrets,
  name: string,
  schema: Schema.Codec<A, unknown>,
) {
  const value = yield* read(secrets, name);
  if (value === null) return null;
  const parsed = Schema.decodeOption(Schema.fromJsonString(schema))(value);
  if (Option.isNone(parsed))
    return yield* new ServerSecretStore.SecretStoreDecodeError({
      resource: name,
      cause: "Invalid relay configuration",
    });
  return parsed.value;
});

const writeJson = <A>(secrets: Secrets, name: string, schema: Schema.Codec<A, unknown>, value: A) =>
  Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
    Effect.mapError(
      () =>
        new ServerSecretStore.SecretStoreEncodeError({
          resource: name,
          cause: "Invalid relay configuration",
        }),
    ),
    Effect.flatMap((encoded) => secrets.set(name, bytes(encoded))),
  );

export const readStandbyRelays = (secrets: Secrets) =>
  readJson(secrets, standbySecret, standbySchema).pipe(Effect.map((value) => value ?? []));

export const writeStandbyRelays = (secrets: Secrets, relays: readonly StandbyRelay[]) =>
  relays.length === 0
    ? secrets.remove(standbySecret)
    : writeJson(secrets, standbySecret, standbySchema, relays);

export const snapshotRelay = Effect.fn("cloud.snapshotRelay")(function* (secrets: Secrets) {
  const [
    relayUrl,
    relayIssuer,
    cloudUserId,
    cloudMintPublicKey,
    environmentCredential,
    endpoint,
    publish,
    hold,
    revoked,
  ] = yield* Effect.forEach(
    [
      RELAY_URL_SECRET,
      RELAY_ISSUER_SECRET,
      CLOUD_LINKED_USER_ID,
      CLOUD_MINT_PUBLIC_KEY,
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      CLOUD_ENDPOINT_RUNTIME_CONFIG,
      PUBLISH_AGENT_ACTIVITY_SECRET,
      HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
      CLOUD_LINK_REVOKED,
    ],
    (key) => read(secrets, key),
  );
  if (!relayUrl || !cloudUserId || !cloudMintPublicKey || !environmentCredential || !endpoint)
    return null;
  const endpointRuntime = Option.getOrNull(decodeRuntimeConfig(endpoint));
  if (endpointRuntime?.providerKind !== "cloudflare_tunnel") return null;
  return {
    config: {
      relayUrl,
      relayIssuer: relayIssuer ?? relayUrl,
      cloudUserId,
      cloudMintPublicKey,
      environmentCredential,
      endpointRuntime,
      ...(cloudUserId === "personal" ? { personalRelayUrl: relayUrl } : {}),
    },
    publishAgentActivity: publish === "true",
    holdWebhooksWhileOffline: hold === "true",
    status: revoked ? ("revoked" as const) : ("standby" as const),
  } satisfies StandbyRelay;
});

// Keep the active slot compatible with single-link installations. Detach its credential
// before changing the destination so concurrent publishers never send it to the next relay.
export const installRelay = Effect.fn("cloud.installRelay")(function* (
  secrets: Secrets,
  relay: StandbyRelay,
  confirmed: string | null,
) {
  const config = relay.config;
  yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
  yield* secrets.remove(CLOUD_LINKED_USER_ID);
  yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
  yield* secrets.set(RELAY_URL_SECRET, bytes(config.relayUrl));
  yield* secrets.set(RELAY_ISSUER_SECRET, bytes(config.relayIssuer ?? config.relayUrl));
  yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, bytes(config.cloudMintPublicKey));
  yield* writeJson(
    secrets,
    CLOUD_ENDPOINT_RUNTIME_CONFIG,
    RelayEnvironmentConfigRequest.fields.endpointRuntime,
    config.endpointRuntime,
  );
  yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, bytes(String(relay.publishAgentActivity)));
  yield* secrets.set(
    HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
    bytes(String(relay.holdWebhooksWhileOffline ?? false)),
  );
  if (relay.status === "revoked") yield* secrets.set(CLOUD_LINK_REVOKED, bytes("true"));
  else yield* secrets.remove(CLOUD_LINK_REVOKED);
  if (confirmed) yield* secrets.set(CLOUD_ENDPOINT_CONFIRMED_ORIGIN, bytes(confirmed));
  yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, bytes(config.environmentCredential));
  yield* secrets.set(CLOUD_LINKED_USER_ID, bytes(config.cloudUserId));
});

// A crash between separate secret writes must restore the whole former binding before startup.
export const beginRelaySwitch = Effect.fn("cloud.beginRelaySwitch")(function* (
  secrets: Secrets,
  active: StandbyRelay,
  standby: readonly StandbyRelay[],
) {
  const confirmed = yield* read(secrets, CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
  yield* writeJson(secrets, journalSecret, journalSchema, { active, confirmed, standby });
  return confirmed;
});
export const commitRelaySwitch = (secrets: Secrets) => secrets.remove(journalSecret);
export const rollbackRelaySwitch = Effect.fn("cloud.rollbackRelaySwitch")(function* (
  secrets: Secrets,
) {
  const journal = yield* readJson(secrets, journalSecret, journalSchema);
  if (journal === null) return;
  yield* installRelay(secrets, journal.active, journal.confirmed);
  yield* writeStandbyRelays(secrets, journal.standby);
  yield* commitRelaySwitch(secrets);
});
export const readRelaySwitch = (secrets: Secrets) =>
  readJson(secrets, journalSecret, journalSchema);
