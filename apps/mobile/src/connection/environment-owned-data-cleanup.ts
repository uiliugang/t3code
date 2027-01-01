import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { Persistence } from "@t3tools/client-runtime/platform";
import { clearIssueCommentDraftsEnvironment } from "@t3tools/client-runtime/state/issues";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Runtime from "../lib/runtime";
import { appAtomRegistry } from "../state/atom-registry";
import { clearThreadComposerErrorsForEnvironment } from "../state/thread-composer-error";
import { clearThreadOutboxEnvironment } from "../state/thread-outbox-removal";
import { clearComposerDraftsEnvironment } from "../state/use-composer-drafts";
import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";
import * as ConnectionStorage from "./storage";

class EnvironmentOwnedDataClearError extends Schema.TaggedError<EnvironmentOwnedDataClearError>()(
  "EnvironmentOwnedDataClearError",
  { cause: Schema.Defect() },
) {}

const tryClear = (clear: () => Promise<void>) =>
  Effect.tryPromise({
    try: clear,
    catch: (cause) => new EnvironmentOwnedDataClearError({ cause }),
  });

const makeCleanup = (store: typeof Persistence.ConnectionTargetStore.Service) =>
  Persistence.EnvironmentOwnedDataCleanup.of({
    clear: Effect.fn("Persistence.EnvironmentOwnedDataCleanup.clear")(function (environmentId) {
      // Each clear settles on its own: a failure must not interrupt a clear that is still running.
      const settle = (
        operation: "outbox" | "drafts",
        clear: Effect.Effect<
          void,
          EnvironmentOwnedDataClearError | Persistence.ConnectionPersistenceError
        >,
      ) =>
        clear.pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear mobile environment-owned data.", {
              environmentId,
              operation,
              ...safeErrorLogAttributes(
                error._tag === "EnvironmentOwnedDataClearError" ? error.cause : error,
              ),
            }),
          ),
        );
      return Effect.all(
        [
          settle(
            "outbox",
            tryClear(() => clearThreadOutboxEnvironment(environmentId)),
          ),
          settle(
            "drafts",
            Effect.flatMap(Effect.all([store.list, store.listUnlisted]), ([targets, unlisted]) =>
              tryClear(() =>
                clearComposerDraftsEnvironment(environmentId, [
                  ...targets.map((target) => target.environmentId),
                  ...unlisted,
                ]),
              ),
            ),
          ),
          Effect.sync(() => clearIssueCommentDraftsEnvironment(appAtomRegistry, environmentId)),
          Effect.sync(() => clearThreadComposerErrorsForEnvironment(environmentId)),
          Effect.ignore(mobileThreadTriageOutboxStore.clearEnvironment(environmentId)),
        ],
        { concurrency: "unbounded", discard: true },
      );
    }),
  });

export const layer = Layer.effect(
  Persistence.EnvironmentOwnedDataCleanup,
  Effect.map(Persistence.ConnectionTargetStore, makeCleanup),
).pipe(Layer.provide(ConnectionStorage.layer), Layer.provide(Runtime.layer));
