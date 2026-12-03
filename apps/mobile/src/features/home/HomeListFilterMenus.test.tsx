import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../layout/workspace/ListFilterMenu", () => ({
  ListFilterMenu: ({
    actions,
    onSelect,
  }: {
    actions: ReadonlyArray<{ id: string; title: string }>;
    onSelect: (id: string) => void;
  }) => (
    <div>
      {actions.map((action) => (
        <button key={action.id} onClick={() => onSelect(action.id)}>
          {action.title}
        </button>
      ))}
    </div>
  ),
}));

import { HomeListFilterMenus } from "./HomeListFilterMenus";

it("selects an environment named all without resetting the scope", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const changes: (EnvironmentId | null)[] = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <HomeListFilterMenus
          environments={[{ environmentId: EnvironmentId.make("all"), label: "Alpha" }]}
          projects={[]}
          selectedEnvironmentId={null}
          selectedProjectKeys={[]}
          onEnvironmentChange={(id) => changes.push(id)}
          onProjectsChange={() => {}}
          onOpenEnvironments={() => {}}
        />,
      ),
    );
    act(() =>
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "Alpha")!
        .click(),
    );
    expect(changes).toEqual(["all"]);
    act(() =>
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "All environments")!
        .click(),
    );
    expect(changes).toEqual(["all", null]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
