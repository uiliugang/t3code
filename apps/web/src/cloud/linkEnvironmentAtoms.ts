import {
  CloudEnvironmentLinkError,
  type CloudLinkTarget,
  createCloudLinkCommands,
  linkEnvironmentToCloud,
  manageCloudRelay,
  readCloudLinkState,
  unlinkEnvironmentFromCloud,
} from "@t3tools/client-runtime/cloud-link";
import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { getMessages, msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { layerRelayHttpClient } from "../lib/runtime";
import { readCachedCloudLinkState } from "./cloudLinkState";
import { officialRelayUrl, personalRelays, primaryPersonalRelay } from "./personalRelay";
import { ensureRelayClientAvailable } from "./relayClientInstall";

const primaryUrl = primaryPersonalRelay?.relayUrl ?? officialRelayUrl;
const host = Effect.map(
  Effect.promise(() => getMessages()),
  (m) => ({
    relayUrl: primaryUrl,
    ...(primaryPersonalRelay ? { personalRelayUrl: primaryPersonalRelay.relayUrl } : {}),
    m,
    prepareTunnel: ensureRelayClientAvailable,
  }),
);

const commands = createCloudLinkCommands(connectionAtomRuntime, "web", host);
const writes = {
  scheduler: createAtomCommandScheduler(),
  concurrency: {
    mode: "serial" as const,
    key: ({ target }: { readonly target: CloudLinkTarget }) => target.environmentId,
  },
};

type LinkInput = Parameters<typeof linkEnvironmentToCloud>[1];
type UnlinkInput = Parameters<typeof unlinkEnvironmentFromCloud>[1];

// A host can fail over independently of the account this window uses for T3 Connect.
const personalClient = (relayUrl: string) =>
  ManagedRelay.make({ relayUrl, clientId: RelayWebClientId }).pipe(
    Effect.provide(layerRelayHttpClient),
  );

const link = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "web:cloud:link-relay",
  execute: (input: LinkInput, registry) => {
    const current = readCachedCloudLinkState(input.target);
    return current?.linked && current.relayUrl && current.relayUrl !== primaryUrl
      ? linkPersonalRelay(current.relayUrl, input)
      : commands.link.run(registry, input);
  },
});

const linkPersonalRelay = Effect.fn("web.linkPersonalRelay")(function* (
  relayUrl: string,
  input: Pick<LinkInput, "target" | "mode">,
) {
  const personal = personalRelays.find((entry) => entry.relayUrl === relayUrl);
  const config = yield* host;
  const failure = () =>
    new CloudEnvironmentLinkError({ message: config.m(msg("Sign in to this relay first.")) });
  if (!personal) return yield* failure();
  const clerkToken = yield* personal.resolveClerkToken.pipe(Effect.mapError(failure));
  const client = yield* personalClient(relayUrl);
  return yield* linkEnvironmentToCloud(
    { ...config, relayUrl, personalRelayUrl: relayUrl },
    { ...input, clerkToken },
  ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, client));
});

const unlink = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "web:cloud:unlink-relay",
  execute: Effect.fnUntraced(function* (input: UnlinkInput, registry) {
    const current = readCachedCloudLinkState(input.target);
    const personal = personalRelays.find((entry) => entry.relayUrl === current?.relayUrl);
    if (!personal || personal.relayUrl === primaryUrl)
      return yield* commands.unlink.run(registry, input);
    const relayUrl = personal.relayUrl;
    const clerkToken = yield* personal.resolveClerkToken.pipe(Effect.orElseSucceed(() => null));
    const client = yield* personalClient(relayUrl);
    yield* unlinkEnvironmentFromCloud(
      { ...(yield* host), relayUrl, personalRelayUrl: relayUrl },
      { ...input, clerkToken },
    ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, client));
  }),
});

export const cloudLinkCommands = { ...commands, link, unlink };

export const changeHostRelay = createRuntimeCommand(connectionAtomRuntime, {
  ...writes,
  label: "web:cloud:manage-relay",
  execute: Effect.fnUntraced(function* (
    input:
      | Parameters<typeof manageCloudRelay>[0]
      | { target: CloudLinkTarget; relayUrl: string; action: "add" },
    registry,
  ) {
    if (input.action !== "add") {
      yield* manageCloudRelay(input);
      return;
    }
    const { target, relayUrl } = input;
    const state = yield* readCloudLinkState({ target });
    if (
      !state.linkableHere ||
      !state.relays?.length ||
      state.relays.some((entry) => entry.relayUrl === relayUrl)
    ) {
      const { m } = yield* host;
      return yield* new CloudEnvironmentLinkError({
        message: m(msg("Could not update T3 Connect access.")),
      });
    }
    if (relayUrl !== primaryUrl) return yield* linkPersonalRelay(relayUrl, { target });
    const session = registry.get(managedRelaySessionAtom);
    const clerkToken = session && (yield* session.readClerkToken());
    if (!clerkToken) {
      const { m } = yield* host;
      return yield* new CloudEnvironmentLinkError({
        message: m(msg("Sign in to this relay first.")),
      });
    }
    yield* commands.link.run(registry, { target, clerkToken });
  }),
});

export const {
  link: linkEnvironment,
  unlink: unlinkEnvironment,
  updatePreferences: updateEnvironmentPreferences,
  checkReachability,
  readLinkState,
} = cloudLinkCommands;
