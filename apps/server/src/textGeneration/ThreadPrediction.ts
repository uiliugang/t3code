import {
  isDelegatedAppThread,
  MAX_THREAD_PREDICTION_LENGTH,
  ModelSelection,
  nativePromptSuggestionsEnabled,
  resolvePromptSuggestionPreference,
  ThreadPredictionError,
  type ThreadPredictionInput,
  type ThreadPredictionResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveVirtualModelTarget } from "@t3tools/shared/virtualModels";
import { threadPredictionSourceRun } from "@t3tools/shared/threadPrediction";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessions from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

export class ThreadPrediction extends Context.Service<
  ThreadPrediction,
  {
    readonly predict: (
      input: ThreadPredictionInput,
    ) => Effect.Effect<ThreadPredictionResult, ThreadPredictionError>;
  }
>()("t3/textGeneration/ThreadPrediction") {}

class PredictionCacheKey extends Data.Class<ThreadPredictionInput & { readonly model: string }> {}

const encodeModel = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generation = yield* TextGeneration.TextGeneration;
  const providerSessions = yield* ProviderSessions.ProviderSessionManagerV2;
  const cache = yield* Cache.make({
    capacity: 128,
    timeToLive: "10 minutes",
    lookup: Effect.fn("ThreadPrediction.generate")(function* (
      input: ThreadPredictionInput & { readonly model: string },
    ) {
      const shell = yield* projections.getThreadShell(input.threadId);
      if (threadPredictionSourceRun(shell) !== input.sourceRunId || !shell) return null;
      const project = yield* projects.get(shell.projectId);
      if (Option.isNone(project)) return null;
      const snapshot = yield* projections.getThreadSnapshotWindow(input.threadId, {
        rowLimit: 32,
        userTurnLimit: 4,
      });
      const messages = snapshot.projection.messages
        .filter(
          (message) =>
            (message.role === "user" || message.role === "assistant") &&
            !message.streaming &&
            !message.notification &&
            !message.idleCompaction &&
            !message.workflowScript &&
            !message.senderThreadId &&
            message.text.trim().length > 0,
        )
        .slice(-8);
      const latestMessage = messages.at(-1);
      if (
        latestMessage?.role !== "assistant" ||
        latestMessage.runId !== input.sourceRunId ||
        !messages.some((message) => message.role === "user")
      )
        return null;
      const server = yield* settings.getSettings;
      const scoped = resolveProjectSettings(server, shell.projectId).settings;
      const sessionModelSelection = shell.modelSelection
        ? {
            instanceId: shell.modelSelection.instanceId,
            model: shell.modelSelection.model,
          }
        : undefined;
      const result = yield* generation
        .generatePredictedMessage({
          cwd: shell.worktreePath ?? project.value.workspaceRoot,
          projectId: shell.projectId,
          messages: messages.map((message) => ({
            role: message.role as "user" | "assistant",
            text: message.text.slice(-3_000),
          })),
          modelSelection: scoped.textGenerationModelSelection,
          ...(sessionModelSelection ? { sessionModelSelection } : {}),
        })
        .pipe(Effect.timeoutOption("20 seconds"));
      return Option.isSome(result) ? result.value.text?.trim() || null : null;
    }),
  });

  const predict = Effect.fn("ThreadPrediction.predict")(
    function* (input: ThreadPredictionInput) {
      const empty = { sourceRunId: input.sourceRunId, text: null };
      const shell = yield* projections.getThreadShell(input.threadId);
      if (threadPredictionSourceRun(shell) !== input.sourceRunId || !shell) return empty;
      const server = yield* settings.getSettings;
      const configured = server.promptSuggestionPreference;
      const fallback = input.suggestionFallback;
      const preference = fallback
        ? resolvePromptSuggestionPreference(server, fallback.legacyModelEnabled)
        : configured;
      if (
        preference &&
        (!preference.enabled || (!fallback && preference.source !== "text-generation"))
      ) {
        return empty;
      }
      const model = Effect.gen(function* () {
        const scoped = resolveProjectSettings(server, shell.projectId).settings;
        const target = resolveVirtualModelTarget(scoped, scoped.textGenerationModelSelection);
        if (target.selection.virtualModelId) return null;
        const cacheKeyModel = target.fallbackBinding
          ? `${yield* encodeModel(target.selection)}|${yield* encodeModel(target.fallbackBinding)}`
          : yield* encodeModel(target.selection);
        return yield* Cache.get(
          cache,
          new PredictionCacheKey({
            threadId: input.threadId,
            sourceRunId: input.sourceRunId,
            model: cacheKeyModel,
          }),
        );
      });
      let text: string | null;
      if (fallback) {
        const native = Effect.gen(function* () {
          if (
            isDelegatedAppThread(shell) ||
            !nativePromptSuggestionsEnabled(server, {
              fallback: true,
              policy: settings.managedPolicy,
            })
          )
            return null;
          const run = yield* projections.getRun(input.threadId, input.sourceRunId);
          const instanceId = run?.providerInstanceId ?? shell.providerInstanceId;
          const driver = server.providerInstances[instanceId]?.driver ?? instanceId;
          if (driver !== "codex" && driver !== "claudeAgent") return null;
          // Providers can skip native suggestions without emitting a terminal frame.
          const suggestion = yield* providerSessions.subscribePromptSuggestion(input.threadId).pipe(
            Stream.filter((value) => value !== null && value.runId === input.sourceRunId),
            Stream.runHead,
            Effect.timeoutOption("4 seconds"),
          );
          return (
            Option.getOrNull(Option.flatten(suggestion))?.text.slice(
              0,
              MAX_THREAD_PREDICTION_LENGTH,
            ) ?? null
          );
        }).pipe(Effect.orElseSucceed(() => null));
        const modelBestEffort = model.pipe(Effect.orElseSucceed(() => null));
        const [first, second] =
          preference?.source === "native" ? [native, modelBestEffort] : [modelBestEffort, native];
        text = (yield* first) ?? (yield* second);
      } else {
        text = yield* model;
      }
      const current = yield* projections.getThreadShell(input.threadId);
      return {
        sourceRunId: input.sourceRunId,
        text: threadPredictionSourceRun(current) === input.sourceRunId ? text : null,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) => new ThreadPredictionError({ threadId: input.threadId, cause })),
      ),
  );

  return ThreadPrediction.of({ predict });
});

export const layer = Layer.effect(ThreadPrediction, make);
