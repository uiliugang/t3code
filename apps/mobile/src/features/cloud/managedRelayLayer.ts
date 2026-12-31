import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";
import {
  personalRelayFetch,
  personalRelaySessions,
  resolvePersonalRelayToken,
} from "./mobileRelay";
import { managedRelayAccessTokenStore } from "./managedRelayTokenStore";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "expo-secure-store",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export function layer(relayUrl: string) {
  const sessions = personalRelaySessions();
  const additional = sessions
    .filter((session) => session.relayUrl !== relayUrl)
    .map((session) => ({
      relayUrl: session.relayUrl,
      accountId: session.accountId,
      resolveClerkToken: resolvePersonalRelayToken(session),
    }));
  return ManagedRelay.layer({
    relayUrl,
    clientId: RelayMobileClientId,
    additionalRelays: () => additional,
    ...(sessions.some((session) => session.relayUrl === relayUrl)
      ? {}
      : { accessTokenStore: managedRelayAccessTokenStore }),
  }).pipe(
    Layer.provideMerge(layerRelayDpopSigner),
    // Native fetch can follow redirects despite RequestInit.redirect, including for push tokens.
    Layer.provide(Layer.fresh(layerRemoteHttpClient(personalRelayFetch))),
  );
}
