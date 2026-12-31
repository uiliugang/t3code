import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_LINK_REVOKED,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  readBoundRelay,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
} from "../cloud/config.ts";
import { publicRelayOrigin } from "../cloud/linkChecks.ts";
import { readRelaySwitch, readStandbyRelays, type StandbyRelay } from "../cloud/standbyRelays.ts";

const OFFICIAL_RELAY = "https://relay.t3.codes";

export function isOfficialActivityRelay(url: string, issuer: string) {
  return url === OFFICIAL_RELAY && publicRelayOrigin(issuer) === OFFICIAL_RELAY;
}

function storedRelay({ config, status, publishAgentActivity }: StandbyRelay) {
  const url = publicRelayOrigin(config.relayUrl);
  if (!url || !config.environmentCredential || status === "paused" || status === "revoked")
    return null;
  return {
    url,
    issuer: config.relayIssuer ?? url,
    environmentCredential: config.environmentCredential,
    publishAgentActivity,
  };
}

export const readAgentActivityRelay = Effect.fn("AgentAwarenessRelay.readConfig", {
  attributes: routineSpan,
})(function* (secrets: ServerSecretStore.ServerSecretStore["Service"]) {
  const read = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );
  const connection = yield* readBoundRelay.pipe(
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
  );
  const issuer = connection && (yield* read(RELAY_ISSUER_SECRET));
  const preference = connection && (yield* read(PUBLISH_AGENT_ACTIVITY_SECRET));
  const revoked = connection && (yield* read(CLOUD_LINK_REVOKED));
  const standby = connection?.url === OFFICIAL_RELAY ? [] : yield* readStandbyRelays(secrets);
  // A switch removes the credential before changing the active slot. Until commit the
  // journal is the last consistent pair of bindings, including their preferences.
  const credential = connection && (yield* read(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
  const journal = yield* readRelaySwitch(secrets);
  const active = journal
    ? storedRelay(journal.active)
    : connection && revoked === null && credential === connection.environmentCredential
      ? {
          ...connection,
          issuer: issuer ?? connection.url,
          publishAgentActivity: isAgentActivityPublishingEnabledValue(preference),
        }
      : null;
  if (active?.url !== OFFICIAL_RELAY) {
    for (const binding of journal?.standby ?? standby) {
      const relay = storedRelay(binding);
      if (relay?.publishAgentActivity && isOfficialActivityRelay(relay.url, relay.issuer))
        return relay;
    }
  }
  return active;
});

export const readAgentActivityPublishingActive = (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) =>
  readAgentActivityRelay(secrets).pipe(
    Effect.map((relay) => relay?.publishAgentActivity === true),
    Effect.orElseSucceed(() => false),
  );
