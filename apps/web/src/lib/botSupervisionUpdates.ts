import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  effectiveBotName,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentServerSettings } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { buildBotSupervisionPatch, isThreadSupervisedByBot } from "./bot";

export type BotSupervisionUpdateResult = AtomCommandResult<ServerSettings, unknown>;

export interface BotSupervisionUpdateDeps {
  /** The current server settings for the environment, used when no authoritative reply is cached. */
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly update: (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">,
  ) => Promise<BotSupervisionUpdateResult>;
}

/** Serializes supervision updates per environment from the newest authoritative settings, so
 * quick writes cannot drop each other's change; a duplicate request for one thread is ignored. */
export function createBotSupervisionUpdates(deps: BotSupervisionUpdateDeps) {
  const latestSettings = new Map<EnvironmentId, ServerSettings>();
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const inFlightThreadKeys = new Set<string>();

  return {
    isInFlight(environmentId: EnvironmentId, threadId: ThreadId): boolean {
      return inFlightThreadKeys.has(threadKey(environmentId, threadId));
    },
    update(
      environmentId: EnvironmentId,
      threadId: ThreadId,
      action: "pause" | "resume",
    ): Promise<BotSupervisionUpdateResult | null> {
      const key = threadKey(environmentId, threadId);
      if (inFlightThreadKeys.has(key)) return Promise.resolve(null);
      inFlightThreadKeys.add(key);

      const previous = queues.get(environmentId) ?? Promise.resolve();
      const next = previous
        .catch(() => {})
        .then(async (): Promise<BotSupervisionUpdateResult | null> => {
          const settings = latestSettings.get(environmentId) ?? deps.readSettings(environmentId);
          if (settings === null) return null;
          const result = await deps.update(
            environmentId,
            buildBotSupervisionPatch(settings, threadId, action),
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

function threadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

const defaultUpdates = createBotSupervisionUpdates({
  readSettings: readEnvironmentServerSettings,
  update: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false, reportDefect: false },
    ),
});

export const updateBotSupervision = defaultUpdates.update;

export interface AppliedDraftBotSupervision {
  readonly result: BotSupervisionUpdateResult;
  readonly botName: string;
}

export interface DraftBotSupervisionDeps {
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly readScope: (environmentId: EnvironmentId) => boolean;
  readonly update: typeof updateBotSupervision;
}

const defaultDraftDeps: DraftBotSupervisionDeps = {
  readSettings: readEnvironmentServerSettings,
  readScope: (environmentId) => readEnvironmentScope(environmentId, AuthSettingsWriteScope),
  update: updateBotSupervision,
};

/**
 * Applies a new thread's explicit supervision override after the thread exists. Returns `null`
 * when there is nothing to do, so the default (inherit the environment setting) costs no RPC.
 */
export async function applyDraftBotSupervision(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  desiredSupervised: boolean | undefined,
  deps: DraftBotSupervisionDeps = defaultDraftDeps,
): Promise<AppliedDraftBotSupervision | null> {
  if (desiredSupervised === undefined) return null;
  const envSettings = deps.readSettings(environmentId);
  if (envSettings === null || !envSettings.botEnabled || !deps.readScope(environmentId)) {
    return null;
  }
  if (isThreadSupervisedByBot(threadId, envSettings) === desiredSupervised) return null;
  const result = await deps.update(environmentId, threadId, desiredSupervised ? "resume" : "pause");
  return result === null ? null : { result, botName: effectiveBotName(envSettings.botName) };
}
