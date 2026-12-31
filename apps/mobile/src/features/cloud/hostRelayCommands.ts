import {
  CloudEnvironmentLinkError,
  type CloudLinkTarget,
  createCloudLinkCommands,
  createCloudLinkStateAtom,
  linkEnvironmentToCloud,
  manageCloudRelay,
  readCloudLinkState,
  requireRelayClient,
  unlinkEnvironmentFromCloud,
} from "@t3tools/client-runtime/cloud-link";
import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentCloudRelayAction } from "@t3tools/contracts";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  personalRelayFetch,
  personalRelaySessions,
  resolvePersonalRelayToken,
} from "./mobileRelay";
import { activeRelayConfig } from "./publicConfig";

export const linkStateAtom = createCloudLinkStateAtom(connectionAtomRuntime);
const host = Effect.map(
  Effect.promise(() => getMessages()),
  (m) => ({
    ...activeRelayConfig(),
    m,
    prepareTunnel: requireRelayClient(m),
  }),
);
const commands = createCloudLinkCommands(connectionAtomRuntime, "mobile", host);
const writes = {
  scheduler: createAtomCommandScheduler(),
  concurrency: {
    mode: "serial" as const,
    key: ({ target }: { readonly target: CloudLinkTarget }) => target.environmentId,
  },
};

type LinkInput = Parameters<typeof linkEnvironmentToCloud>[1];
type UnlinkInput = Parameters<typeof unlinkEnvironmentFromCloud>[1];
export type RelayAction = EnvironmentCloudRelayAction["action"] | "add";
interface RelayChange {
  readonly target: CloudLinkTarget;
  readonly relayUrl: string;
  readonly action: RelayAction;
}

// The access writer refreshes the host before saving. Its active relay can differ
// from this phone's primary account after a switch or automatic failover.
function currentLink(registry: AtomRegistry.AtomRegistry, target: CloudLinkTarget) {
  return AsyncResult.getOrElse(registry.get(linkStateAtom(target.environmentId)), () => null);
}

const personalClient = (relayUrl: string) =>
  ManagedRelay.layer({ relayUrl, clientId: RelayMobileClientId }).pipe(
    Layer.provide(Layer.fresh(layerRemoteHttpClient(personalRelayFetch))),
  );

const linkPersonal = Effect.fn("mobile.linkPersonalRelay")(function* (
  relayUrl: string,
  input: Pick<LinkInput, "target" | "mode">,
) {
  const personal = personalRelaySessions().find((session) => session.relayUrl === relayUrl);
  const config = yield* host;
  const failure = (cause?: unknown) =>
    new CloudEnvironmentLinkError({
      cause,
      message: config.m(msg("Sign in to this relay first.")),
    });
  if (!personal) return yield* failure();
  const clerkToken = yield* resolvePersonalRelayToken(personal).pipe(Effect.mapError(failure));
  yield* linkEnvironmentToCloud(
    { ...config, relayUrl, personalRelayUrl: relayUrl },
    { ...input, clerkToken },
  ).pipe(Effect.provide(personalClient(relayUrl)));
});

const link = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "mobile:cloud:link-relay",
  execute: (input: LinkInput, registry) => {
    const current = currentLink(registry, input.target);
    return current?.linked && current.relayUrl && current.relayUrl !== activeRelayConfig().relayUrl
      ? linkPersonal(current.relayUrl, input)
      : commands.link.run(registry, input);
  },
});

const unlink = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "mobile:cloud:unlink-relay",
  execute: Effect.fn("mobile.unlinkRelay")(function* (
    input: UnlinkInput,
    registry: AtomRegistry.AtomRegistry,
  ) {
    const current = currentLink(registry, input.target);
    const config = yield* host;
    if ((current?.relays?.length ?? 0) > 1) {
      return yield* new CloudEnvironmentLinkError({
        message: config.m(msg("Remove standby relays before turning off T3 Connect.")),
      });
    }
    const relayUrl = current?.relayUrl;
    if (!relayUrl || relayUrl === config.relayUrl)
      return yield* commands.unlink.run(registry, input);
    const personal = personalRelaySessions().find((session) => session.relayUrl === relayUrl);
    if (!personal) {
      return yield* new CloudEnvironmentLinkError({
        message: config.m(msg("Sign in to this relay first.")),
      });
    }
    const clerkToken = yield* resolvePersonalRelayToken(personal).pipe(
      Effect.orElseSucceed(() => null),
    );
    yield* unlinkEnvironmentFromCloud(
      { ...config, relayUrl, personalRelayUrl: relayUrl },
      { ...input, clerkToken },
    ).pipe(Effect.provide(personalClient(relayUrl)));
  }),
});

export const cloudLinkCommands = { ...commands, link, unlink };

export const changeRelay = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "mobile:host-relays",
  execute: Effect.fn("mobile.changeHostRelay")(function* (
    { target, relayUrl, action }: RelayChange,
    registry: AtomRegistry.AtomRegistry,
  ) {
    if (action !== "add") {
      yield* manageCloudRelay({ target, relayUrl, action });
      return;
    }
    const config = yield* host;
    const state = yield* readCloudLinkState({ target });
    if (
      !state.linkableHere ||
      !state.relays?.length ||
      state.relays.some((row) => row.relayUrl === relayUrl)
    ) {
      return yield* new CloudEnvironmentLinkError({
        message: config.m(msg("Could not update T3 Connect access.")),
      });
    }
    if (relayUrl !== config.relayUrl) return yield* linkPersonal(relayUrl, { target });
    const session = registry.get(managedRelaySessionAtom);
    const clerkToken = session && (yield* session.readClerkToken());
    if (!clerkToken) {
      return yield* new CloudEnvironmentLinkError({
        message: config.m(msg("Sign in to this relay first.")),
      });
    }
    yield* commands.link.run(registry, { target, clerkToken });
  }),
});
