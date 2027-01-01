import { TokenStore } from "@t3tools/client-runtime/authorization";
import { EnvironmentRegistry, removedWithRelay } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg, plural, part } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { MobileSecureStorage } from "../../persistence/mobile-secure-storage";
import { archiveCloudComposerDrafts } from "../../state/use-composer-drafts";
import {
  personalRelayDraftOwner,
  personalRelaySession,
  personalRelaySessions,
  relaySourceKey,
} from "./mobileRelay";

export class CloudDraftArchiveError extends Schema.TaggedError<
  CloudDraftArchiveError,
  { readonly brand: unique symbol }
>()("CloudDraftArchiveError", {
  environmentCount: Schema.Number,
  hasAccountId: Schema.Boolean,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`${plural(
        { count: this.environmentCount },
        {
          other: part`Could not preserve local drafts for ${{ count: this.environmentCount }} cloud environments before sign-out.`,
        },
      )}`,
    ];
  }
}

export const removeCloudEnvironments = createRuntimeCommand(connectionAtomRuntime, {
  label: "cloud:preserve-drafts-and-remove-environments",
  execute: Effect.fn("removeCloudEnvironments")(function* (accountId: string | null) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const entries = yield* SubscriptionRef.get(registry.entries);
    const unlisted = yield* registry.unlisted;
    const environmentIds = new Set([
      ...[...entries.values()].filter(removedWithRelay).map((entry) => entry.target.environmentId),
      ...unlisted,
    ]);
    const primary = personalRelaySession();
    const ownerByEnvironment = new Map<EnvironmentId, string>();
    const secondary = new Set(
      personalRelaySessions()
        .filter((session) => session !== primary)
        .map(personalRelayDraftOwner),
    );
    const recorded: string[] = [];
    const storage = yield* MobileSecureStorage;
    if (
      accountId &&
      secondary.size &&
      (!primary || personalRelayDraftOwner(primary) === accountId)
    ) {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const tokens = yield* TokenStore.RemoteDpopAccessTokenStore;
      const subject = primary?.accountId ?? accountId;
      for (const id of environmentIds) {
        const key = relaySourceKey(relay.relayUrl, subject, id);
        const saved = yield* storage.getItem(key);
        if (saved) recorded.push(key);
        let source = saved ?? relay.environmentSource?.(subject, id);
        if (!source) {
          const token = Option.getOrNull(yield* tokens.get(id));
          if (token?.accountId === subject) source = token.relaySource;
        }
        if (source && secondary.has(source)) ownerByEnvironment.set(id, source);
      }
    }
    const known = [...entries.keys(), ...unlisted];
    // Backup failure must retain local file owners so a later sign-in can retry.
    yield* Effect.tryPromise({
      try: () => archiveCloudComposerDrafts(accountId, environmentIds, known, ownerByEnvironment),
      catch: (cause) =>
        new CloudDraftArchiveError({
          environmentCount: environmentIds.size,
          hasAccountId: accountId !== null,
          cause,
        }),
    });
    yield* registry.removeRelayEnvironments();
    for (const key of recorded) yield* Effect.ignore(storage.removeItem(key));
  }),
});
