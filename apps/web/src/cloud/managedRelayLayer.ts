import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";

import { personalRelays } from "./personalRelay";
import { loadOrCreateProofKey } from "./dpop";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = (relayUrl: string) =>
  ManagedRelay.layer({
    relayUrl,
    clientId: RelayWebClientId,
    additionalRelays: () => personalRelays.filter((entry) => entry.relayUrl !== relayUrl),
  }).pipe(Layer.provideMerge(layerRelayDpopSigner));
