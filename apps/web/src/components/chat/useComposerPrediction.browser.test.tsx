import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  RunId,
  ThreadId,
  type PromptSuggestionPreference,
  type ServerConfig,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const environmentId = EnvironmentId.make("prediction-env");
const threadId = ThreadId.make("prediction-thread");
const sourceRunId = RunId.make("prediction-run");

const configAtom = Atom.make<ServerConfig | null>(null);
const canPredictAtom = Atom.make(true);
const runAtomCommandSpy = vi.fn();

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => configAtom,
  },
}));

vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    predictMessage: {
      permissionAtom: () => canPredictAtom,
    },
  },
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
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      promptSuggestionPreference: preference,
    },
  }) as unknown as ServerConfig;

const makeThread = (status: "completed" | "running"): EnvironmentThreadShell =>
  ({
    source: {
      id: threadId,
      status,
      latestRunId: sourceRunId,
      activeRunId: status === "running" ? sourceRunId : null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      hasActionableProposedPlan: false,
      archivedAt: null,
      deletedAt: null,
    },
  }) as unknown as EnvironmentThreadShell;

function Harness({
  registry,
  thread,
  allowed = true,
}: {
  registry: AtomRegistry.AtomRegistry;
  thread: EnvironmentThreadShell | null;
  allowed?: boolean;
}) {
  return (
    <RegistryContext.Provider value={registry}>
      <Probe thread={thread} allowed={allowed} />
    </RegistryContext.Provider>
  );
}

function Probe({ thread, allowed }: { thread: EnvironmentThreadShell | null; allowed: boolean }) {
  const prediction = useComposerPrediction({
    environmentId,
    threadId,
    thread,
    allowed,
    legacyModelEnabled: false,
    legacyModelSelected: false,
  });
  return (
    <div>
      <span data-testid="use-fallback">{String(prediction.useFallback)}</span>
      <span data-testid="prediction-text">{prediction.text ?? ""}</span>
    </div>
  );
}

it("keeps useFallback true while a run is active and refreshes prediction when suggestion priority changes", async () => {
  runAtomCommandSpy.mockReset();
  runAtomCommandSpy
    .mockResolvedValueOnce({ _tag: "Success", value: { sourceRunId, text: null } })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { sourceRunId, text: "Run focused tests" },
    });

  const registry = AtomRegistry.make();
  registry.set(configAtom, makeConfig({ enabled: true, source: "native" }));

  await using screen = await render(
    <Harness registry={registry} thread={makeThread("running")} />,
    {
      router: "/",
    },
  );

  // While a turn is running (sourceRunId === null), fallback-capable servers must keep useFallback true
  // so ChatComposer does not churn v2.promptSuggestion subscriptions on every turn.
  await expect.element(screen.getByTestId("use-fallback")).toHaveTextContent("true");
  expect(runAtomCommandSpy).not.toHaveBeenCalled();

  await screen.rerender(<Harness registry={registry} thread={makeThread("completed")} />);
  await expect.element(screen.getByTestId("use-fallback")).toHaveTextContent("true");
  await expect.poll(() => runAtomCommandSpy.mock.calls.length).toBe(1);
  expect(runAtomCommandSpy.mock.calls[0]?.[2]).toEqual({
    environmentId,
    input: {
      threadId,
      sourceRunId,
      suggestionFallback: { legacyModelEnabled: false },
    },
  });
  await expect.element(screen.getByTestId("prediction-text")).toHaveTextContent("");

  // Switching suggestion priority must invalidate the cached null result for the same completed run.
  await act(() => {
    registry.set(configAtom, makeConfig({ enabled: true, source: "text-generation" }));
  });
  await expect.poll(() => runAtomCommandSpy.mock.calls.length).toBe(2);
  expect(runAtomCommandSpy.mock.calls[1]?.[2]).toEqual({
    environmentId,
    input: {
      threadId,
      sourceRunId,
      suggestionFallback: { legacyModelEnabled: false },
    },
  });
  await expect
    .element(screen.getByTestId("prediction-text"))
    .toHaveTextContent("Run focused tests");
});
