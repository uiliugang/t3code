import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { canReadThreadAttachment, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

export const layer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    // Optional so standalone provider layers in tests probe at once.
    const lifecycleEvents = yield* Effect.serviceOption(
      ServerLifecycleEvents.ServerLifecycleEvents,
    );
    // Optional so hosts built without the preview layer still construct.
    const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
    // Optional like the services above; without it the bundled policy still applies.
    const manifest = yield* Effect.serviceOption(ModelManifest.ModelManifest);
    const currentManifest = Option.match(manifest, {
      onNone: () => Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      onSome: (service) => service.current,
    });
    const activeSessionsByInstance = new Map<ProviderInstanceId, number>();
    const lastActivityNanosByInstance = new Map<ProviderInstanceId, bigint>();
    const activityPubSub = yield* Effect.acquireRelease(
      PubSub.unbounded<ProviderInstanceId>(),
      PubSub.shutdown,
    );
    const recordActivity = (instanceId: ProviderInstanceId, nowNanos: bigint) => {
      lastActivityNanosByInstance.delete(instanceId);
      lastActivityNanosByInstance.set(instanceId, nowNanos);
      if (lastActivityNanosByInstance.size > 256) {
        const oldest = lastActivityNanosByInstance.keys().next();
        if (!oldest.done) {
          lastActivityNanosByInstance.delete(oldest.value);
        }
      }
    };
    return ProviderHost.ProviderHost.of({
      compatibility: Effect.fn("ProviderHost.compatibility")(function* (driver, version) {
        return ModelManifest.providerCompatibility(yield* currentManifest, driver, version);
      }),
      paths: {
        cwd: config.cwd,
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        providerStatusCacheDir: config.providerStatusCacheDir,
        attachmentsDir: config.attachmentsDir,
      },
      settings: {
        get: serverSettings.getSettings,
        withSnapshot: serverSettings.withSettingsSnapshot,
        changes: serverSettings.streamChanges,
        subscribe: serverSettings.subscribeChanges,
      },
      shouldRunBackgroundWork: backgroundPolicy.shouldRunScopeWork,
      trackProviderSession: Effect.fn("ProviderHost.trackProviderSession")(function* (instanceId) {
        const now = yield* Clock.monotonicTimeNanos;
        const previousCount = activeSessionsByInstance.get(instanceId) ?? 0;
        activeSessionsByInstance.set(instanceId, previousCount + 1);
        recordActivity(instanceId, now);
        if (previousCount === 0) {
          yield* PubSub.publish(activityPubSub, instanceId);
        }
        let released = false;
        return Effect.suspend(() => {
          if (released) return Effect.void;
          released = true;
          const remaining = (activeSessionsByInstance.get(instanceId) ?? 1) - 1;
          if (remaining <= 0) {
            activeSessionsByInstance.delete(instanceId);
          } else {
            activeSessionsByInstance.set(instanceId, remaining);
          }
          return Clock.monotonicTimeNanos.pipe(
            Effect.tap((releasedAt) => Effect.sync(() => recordActivity(instanceId, releasedAt))),
            Effect.asVoid,
          );
        });
      }),
      hasRecentProviderActivity: Effect.fn("ProviderHost.hasRecentProviderActivity")(
        function* (instanceId, recentWindowMs) {
          if ((activeSessionsByInstance.get(instanceId) ?? 0) > 0) {
            return true;
          }
          const last = lastActivityNanosByInstance.get(instanceId);
          if (last === undefined) {
            return false;
          }
          const now = yield* Clock.monotonicTimeNanos;
          if (!Number.isFinite(recentWindowMs)) {
            return recentWindowMs > 0;
          }
          const recentWindowNanos = BigInt(Math.max(0, Math.trunc(recentWindowMs))) * 1_000_000n;
          if (now - last >= recentWindowNanos) {
            lastActivityNanosByInstance.delete(instanceId);
            return false;
          }
          return true;
        },
      ),
      providerActivityChanges: Stream.fromPubSub(activityPubSub),
      ...Option.match(lifecycleEvents, {
        onNone: () => ({}),
        onSome: (events) => ({ awaitServerReady: events.awaitReady }),
      }),
      ...Option.match(portDiscovery, {
        onNone: () => ({}),
        onSome: (discovery) => ({ trackAgent: discovery.trackAgent }),
      }),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment }),
      canReadThreadAttachment: canReadThreadAttachment(fileSystem, config.attachmentsDir),
      // DocumentText owns the path-resolution span.
      resolveExtractedTextPath: Effect.fnUntraced(
        function* (path) {
          return yield* DocumentText.resolveExtractedTextPath(path);
        },
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
      credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
        return ProviderCredentialStore.make(namespace, bindingId).pipe(
          Effect.map((store) => ({
            binding: store.binding,
            get: store.get.pipe(
              Effect.mapError((cause) => new ProviderCredentialError({ operation: "get", cause })),
            ),
            set: (credentials: Uint8Array) =>
              store
                .set(credentials)
                .pipe(
                  Effect.mapError(
                    (cause) => new ProviderCredentialError({ operation: "set", cause }),
                  ),
                ),
            remove: store.remove.pipe(
              Effect.mapError(
                (cause) => new ProviderCredentialError({ operation: "remove", cause }),
              ),
            ),
          })),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provideService(Digest.Digest, digest),
        );
      }),
    });
  }),
);
