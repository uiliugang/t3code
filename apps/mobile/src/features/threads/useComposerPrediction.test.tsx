import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type PromptSuggestionPreference,
  type ServerConfig,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("mobile-prediction-env");
const threadId = ThreadId.make("mobile-prediction-thread");
const sourceRunId = RunId.make("mobile-prediction-run");

const { runAtomCommandSpy } = vi.hoisted(() => ({
  runAtomCommandSpy: vi.fn(),
}));

vi.mock("../../state/orchestration", async () => {
  const { Atom } = await import("effect/reactivity");
  const canPredictAtom = Atom.make(true);
  return {
    orchestrationEnvironment: {
      predictMessage: {
        permissionAtom: () => canPredictAtom,
      },
      v2: {
        promptSuggestion: () => null,
      },
    },
  };
});

vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({ showPredictedMessages: false })),
  };
});

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null }),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (...args: unknown[]) => runAtomCommandSpy(...args),
  squashAtomCommandFailure: (failure: unknown) => failure,
}));

import { useComposerPrediction } from "./useComposerPrediction";

const makeConfig = (preference: PromptSuggestionPreference): ServerConfig =>
  ({
    threadPredictions: true,
    promptSuggestionFallback: true,
    providers: [],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      promptSuggestionPreference: preference,
    },
  }) as unknown as ServerConfig;

const thread = {
  environmentId,
  id: threadId,
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-5-5",
  },
  source: {
    id: threadId,
    status: "completed",
    latestRunId: sourceRunId,
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    hasActionableProposedPlan: false,
    archivedAt: null,
    deletedAt: null,
  },
} as unknown as EnvironmentThreadShell;

it("refreshes the mobile prediction for the current run when suggestion priority changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  runAtomCommandSpy.mockReset();
  runAtomCommandSpy
    .mockResolvedValueOnce({ _tag: "Success", value: { sourceRunId, text: null } })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { sourceRunId, text: "Check mobile diff" },
    });

  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  let latestText: string | null = null;

  function Probe({ config }: { config: ServerConfig }) {
    latestText = useComposerPrediction(thread, true, config).text;
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe config={makeConfig({ enabled: true, source: "native" })} />
      </RegistryContext.Provider>,
    );
  });

  expect(runAtomCommandSpy).toHaveBeenCalledTimes(1);
  expect(runAtomCommandSpy.mock.calls[0]?.[2]).toEqual({
    environmentId,
    input: {
      threadId,
      sourceRunId,
      suggestionFallback: { legacyModelEnabled: false },
    },
  });
  expect(latestText).toBeNull();

  await act(async () => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe config={makeConfig({ enabled: true, source: "text-generation" })} />
      </RegistryContext.Provider>,
    );
  });

  expect(runAtomCommandSpy).toHaveBeenCalledTimes(2);
  expect(runAtomCommandSpy.mock.calls[1]?.[2]).toEqual({
    environmentId,
    input: {
      threadId,
      sourceRunId,
      suggestionFallback: { legacyModelEnabled: false },
    },
  });
  expect(latestText).toBe("Check mobile diff");
  act(() => root.unmount());
});
