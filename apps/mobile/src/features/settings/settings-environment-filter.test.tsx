import type { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    environments: [] as ReadonlyArray<{
      readonly environmentId: string;
      readonly label: string;
      readonly displayUrl: null;
      readonly relayManaged: boolean;
      readonly connection: { readonly phase: string };
      readonly serverConfig: { readonly settings: object } | null;
    }>,
  },
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "repository" }),
}));

import {
  SettingsEnvironmentFilterProvider,
  useSettingsEnvironmentFilter,
} from "./settings-environment-filter";

it("keeps the Settings selection while open and resets it when Settings closes", () => {
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.environments = [
    {
      environmentId: "env",
      label: "Env",
      displayUrl: null,
      relayManaged: false,
      connection: { phase: "connected" },
      serverConfig: { settings: {} },
    },
  ];
  let filter: {
    readonly selectedIds: ReadonlySet<EnvironmentId> | null;
    readonly lockSelection: () => void;
  } | null = null;
  const Probe = () => {
    filter = useSettingsEnvironmentFilter();
    return null;
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (open: boolean) =>
    root.render(
      <SettingsEnvironmentFilterProvider open={open}>
        <Probe />
      </SettingsEnvironmentFilterProvider>,
    );

  try {
    act(() => render(true));
    expect(filter!.selectedIds).toBeNull();
    act(() => filter!.lockSelection());
    expect(filter!.selectedIds).toEqual(new Set(["env"]));

    act(() => render(true));
    expect(filter!.selectedIds).toEqual(new Set(["env"]));

    act(() => render(false));
    expect(filter!.selectedIds).toBeNull();
  } finally {
    act(() => root.unmount());
    if (actEnvironment)
      Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});
