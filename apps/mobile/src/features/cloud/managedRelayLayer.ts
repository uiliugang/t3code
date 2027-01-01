import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureStore from "expo-secure-store";

import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import { loadOrCreateProofKey } from "./dpop";
import {
  personalRelayFetch,
  personalRelaySessions,
  relaySourceKey,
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
    rememberEnvironmentSource: (accountId, id, source) => {
      const key = relaySourceKey(relayUrl, accountId, id);
      return Effect.tryPromise({
        try: () =>
          SecureStore.setItemAsync(key, source, {
            keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
          }),
        catch: (cause) => new MobileSecureStorageError({ operation: "write", key, cause }),
      });
    },
    ...(sessions.some((session) => session.relayUrl === relayUrl)
      ? {}
      : { accessTokenStore: managedRelayAccessTokenStore }),
  }).pipe(
    Layer.provideMerge(layerRelayDpopSigner),
    // Native fetch can follow redirects despite RequestInit.redirect, including for push tokens.
    Layer.provide(Layer.fresh(layerRemoteHttpClient(personalRelayFetch))),
  );
}
