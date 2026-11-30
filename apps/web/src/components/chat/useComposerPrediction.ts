import { useAtomValue, RegistryContext } from "@effect/atom-react";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import {
  resolvePromptSuggestionPreference,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  composerPredictionKey,
  createComposerPredictionController,
} from "@t3tools/client-runtime/composer-prediction";
import { threadPredictionSourceRun } from "@t3tools/shared/threadPrediction";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";

export function useComposerPrediction(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly thread: EnvironmentThreadShell | null;
  readonly allowed: boolean;
  readonly legacyModelEnabled: boolean;
  readonly legacyModelSelected: boolean;
}) {
  const registry = useContext(RegistryContext);
  const canPredict = useAtomValue(
    orchestrationEnvironment.predictMessage.permissionAtom(input.environmentId),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const [controller] = useState(() =>
    createComposerPredictionController(
      async ({ environmentId, threadId, sourceRunId, suggestionFallback }) => {
        const result = await runAtomCommand(
          registry,
          orchestrationEnvironment.predictMessage,
          {
            environmentId,
            input: {
              threadId,
              sourceRunId,
              ...(suggestionFallback ? { suggestionFallback } : {}),
            },
          },
          { reportFailure: false, reportDefect: false },
        );
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value.text;
      },
    ),
  );
  const sourceRunId = threadPredictionSourceRun(input.thread?.source);
  const useFallback =
    canPredict && config?.threadPredictions === true && config.promptSuggestionFallback === true;
  const { legacyModelEnabled } = input;
  const fallbackPreference = useFallback
    ? resolvePromptSuggestionPreference(config.settings, legacyModelEnabled)
    : null;
  const enabled =
    input.allowed &&
    canPredict &&
    config?.threadPredictions === true &&
    (fallbackPreference ? fallbackPreference.enabled : input.legacyModelSelected);
  const { environmentId, threadId } = input;
  const target = sourceRunId && {
    environmentId,
    threadId,
    sourceRunId,
    ...(fallbackPreference
      ? {
          suggestionFallback: { legacyModelEnabled },
          preferenceSource: fallbackPreference.source,
        }
      : {}),
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes the prediction request lifecycle with the active composer and server capability
  useEffect(() => {
    controller.update(enabled ? target : null);
  }, [controller, enabled, target]);
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const key = target ? composerPredictionKey(target) : null;
  return {
    useFallback,
    text: enabled && key === snapshot.key ? snapshot.text : null,
    dismiss: () => {
      if (key) controller.dismiss(key);
    },
  };
}
