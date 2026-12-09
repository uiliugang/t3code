import type { EnvironmentId } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  saved: [] as unknown[],
  syncedBotEnvironments: [] as Array<EnvironmentId | null>,
}));

vi.mock("../../state/bot", () => ({
  syncWorkspaceBotEnvironmentId: (environmentId: EnvironmentId | null) => {
    harness.syncedBotEnvironments.push(environmentId);
  },
}));
vi.mock("../../state/preferences", () => ({ saveMobilePreferences: {} }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (value: unknown) => {
    harness.saved.push(value);
    return { _tag: "Success", value: undefined };
  },
}));

import { HomeListOptionsProvider, useHomeListOptions } from "./home-list-options";

const ENVIRONMENT = "env-1" as EnvironmentId;
const AVAILABLE = new Set([ENVIRONMENT]);

beforeEach(() => {
  harness.saved = [];
  harness.syncedBotEnvironments = [];
});

it("saves the scope from every update made in one event", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  harness.saved = [];
  let controls: ReturnType<typeof useHomeListOptions> | undefined;
  function Probe() {
    const result = useHomeListOptions(AVAILABLE);
    useLayoutEffect(() => {
      controls = result;
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      <HomeListOptionsProvider projectGroupingMode="repository">
        <Probe />
      </HomeListOptionsProvider>,
    ),
  );
  const first = "env-1:project-1";
  const second = "env-2:project-2";
  act(() => {
    controls!.setSelectedEnvironmentId(ENVIRONMENT);
    controls!.setSelectedProjectKeys([first, second]);
  });

  expect(harness.saved.at(-1)).toEqual({
    threadListFilters: {
      environmentId: ENVIRONMENT,
      projectKey: null,
      projectKeys: [first, second],
    },
  });
  expect(controls!.options.selectedEnvironmentId).toBe(ENVIRONMENT);
  expect(controls!.options.selectedProjectKeys).toEqual([first, second]);
  // Selecting an environment also retargets the bottom Bot tab.
  expect(harness.syncedBotEnvironments).toEqual([ENVIRONMENT]);

  act(() => controls!.setSelectedEnvironmentId(null));
  expect(controls!.options.selectedProjectKeys).toEqual([first, second]);
  expect(harness.saved.at(-1)).toEqual({
    threadListFilters: { environmentId: null, projectKey: null, projectKeys: [first, second] },
  });
  // Returning to "all environments" clears the Bot tab's environment too.
  expect(harness.syncedBotEnvironments).toEqual([ENVIRONMENT, null]);

  act(() => controls!.setSelectedProjectKeys([first]));
  expect(harness.saved.at(-1)).toEqual({
    threadListFilters: { environmentId: null, projectKey: first },
  });
  act(() => controls!.setSelectedProjectKeys([]));
  expect(harness.saved.at(-1)).toEqual({
    threadListFilters: { environmentId: null, projectKey: null },
  });
  // Project-only changes must leave the Bot environment untouched.
  expect(harness.syncedBotEnvironments).toEqual([ENVIRONMENT, null]);
});

it.each([
  [{ environmentId: ENVIRONMENT, projectKey: "legacy" }, ["legacy"]],
  [{ environmentId: ENVIRONMENT, projectKey: null, projectKeys: ["a", "b"] }, ["a", "b"]],
] as const)("restores saved project filters from %j", async (savedFilters, selected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  function Probe() {
    const { options } = useHomeListOptions(AVAILABLE);
    return <span>{JSON.stringify(options.selectedProjectKeys)}</span>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      <HomeListOptionsProvider projectGroupingMode="repository" savedFilters={savedFilters}>
        <Probe />
      </HomeListOptionsProvider>,
    ),
  );
  expect(container.textContent).toBe(JSON.stringify(selected));
});
