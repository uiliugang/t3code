import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Platform } from "react-native";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";

import * as Dpop from "../features/cloud/dpop";
import * as ManagedRelayLayer from "../features/cloud/managedRelayLayer";
import { restoreMobileRelay } from "../features/cloud/mobileRelay";
import { activeRelayConfig } from "../features/cloud/publicConfig";
import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { isProtectedDataAvailableSync, whenProtectedDataAvailable } from "./protectedData";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

export async function prepareMobileRelay() {
  if (!isProtectedDataAvailableSync()) await whenProtectedDataAvailable();
  await restoreMobileRelay();
}

const layerHttpClient = layerRemoteHttpClient((input, init) =>
  Platform.OS === "android" && init?.redirect === "error"
    ? import("expo/fetch").then(({ fetch: expoFetch }) => expoFetch(input, init))
    : fetch(input, init),
);

type RuntimeLayerSource =
  | ReturnType<typeof ManagedRelayLayer.layer>
  | typeof NativeWebSocket.layer
  | typeof Dpop.layer
  | typeof layerHttpClient
  | typeof Persistence.layer;

const layerRuntime = Layer.merge(
  Layer.unwrap(
    Effect.promise(prepareMobileRelay).pipe(
      Effect.map(() =>
        ManagedRelayLayer.layer(activeRelayConfig().relayUrl ?? "http://relay.invalid"),
      ),
    ),
  ),
  NativeWebSocket.layer,
).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(
    Layer.effectDiscard(
      Effect.suspend(() =>
        isProtectedDataAvailableSync() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
      ),
    ),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
