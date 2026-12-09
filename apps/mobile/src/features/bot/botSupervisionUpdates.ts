import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { buildMobileBotSupervisionPatch } from "./bot.logic";

export type MobileBotSupervisionUpdateResult = AtomCommandResult<ServerSettings, unknown>;

export interface MobileBotSupervisionUpdateDeps {
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly update: (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">,
  ) => Promise<MobileBotSupervisionUpdateResult>;
}

/**
 * Serializes supervision updates per environment and computes each patch from the newest
 * authoritative settings. Quick taps or switching threads mid-request would otherwise both read
 * the same stale snapshot and the later write would undo the earlier one.
 */
function createMobileBotSupervisionUpdates(deps: MobileBotSupervisionUpdateDeps) {
  const latestSettings = new Map<EnvironmentId, ServerSettings>();
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const inFlightThreadKeys = new Set<string>();

  return {
    update(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      action: "pause" | "resume",
    ): Promise<MobileBotSupervisionUpdateResult | null> {
      const key = `${environmentId}:${threadId}`;
      if (inFlightThreadKeys.has(key)) return Promise.resolve(null);
      inFlightThreadKeys.add(key);

      const previous = queues.get(environmentId) ?? Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(async (): Promise<MobileBotSupervisionUpdateResult | null> => {
          const settings = latestSettings.get(environmentId) ?? deps.readSettings(environmentId);
          if (settings === null) return null;
          const result = await deps.update(
            environmentId,
            buildMobileBotSupervisionPatch(settings, threadId, action),
          );
          if (result._tag === "Success") latestSettings.set(environmentId, result.value);
          return result;
        });
      queues.set(environmentId, next);
      return next.finally(() => {
        if (queues.get(environmentId) === next) {
          queues.delete(environmentId);
          // The queue drained, so the cached reply is no longer authoritative: a later write must
          // re-read live settings to pick up changes made outside this queue.
          latestSettings.delete(environmentId);
        }
        inFlightThreadKeys.delete(key);
      });
    },
  };
}

const defaultUpdates = createMobileBotSupervisionUpdates({
  readSettings: (environmentId) =>
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings ?? null,
  update: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false, reportDefect: false },
    ),
});

export const updateMobileBotSupervision = defaultUpdates.update;
