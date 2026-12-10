import { Atom } from "effect/reactivity";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({ disconnected: false }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  Animated: {
    Value: vi.fn(function (value: number) {
      return { value };
    }),
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  },
}));
vi.mock("gt-react-native", () => ({ useMessages: () => () => "" }));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => true }));
vi.mock("../../state/workspace", () => ({ useWorkspaceState: () => ({ state: {} }) }));
vi.mock("../../state/threads", () => ({
  syncingThreadsEnvironmentIdsAtom: Atom.make(new Set<string>()),
}));
vi.mock("./workspace-connection-status", () => ({
  workspaceConnectionStatusPresentation: () =>
    harness.disconnected ? { label: "Disconnected", showsProgress: false } : null,
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1 }),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import {
  WorkspaceConnectionStatusProvider,
  WorkspaceConnectionTitle,
} from "./WorkspaceConnectionTitle";

it("keeps an open scope menu mounted when connection status appears and clears", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.disconnected = false;
  function Menu() {
    const [open, setOpen] = useState(false);
    return <button onClick={() => setOpen(true)}>{open ? "menu open" : "menu closed"}</button>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(
        <WorkspaceConnectionStatusProvider>
          <WorkspaceConnectionTitle keepBrand brand={<Menu />} />
        </WorkspaceConnectionStatusProvider>,
      ),
    );
  try {
    render();
    act(() => container.querySelector("button")!.click());
    expect(container.textContent).toBe("menu open");
    harness.disconnected = true;
    render();
    expect(container.textContent).toBe("menu open");
    harness.disconnected = false;
    render();
    expect(container.textContent).toBe("menu open");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
