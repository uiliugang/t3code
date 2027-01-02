import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render, stubGlobal } from "../../test/render";
import { applyThemePalette } from "../themePalette";
import { SidebarChromeHeader } from "./sidebar/SidebarChrome";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; keep the chrome header mounted to exercise its top-right controls.
vi.mock(import("./Sidebar"), () => ({
  default: (() => <SidebarChromeHeader isElectron={false} />) as never,
}));

import { AppSidebarLayout } from "./AppSidebarLayout";

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });

  it("places history navigation to the left of the top-right sidebar collapse button and toggles cleanly", async () => {
    localStorage.removeItem("chat_thread_sidebar_open");
    await page.viewport(1280, 800);
    await using screen = await render(
      <AppSidebarLayout>
        <main>
          <header className="drag-region h-[var(--workspace-topbar-height)]" />
        </main>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    const control = screen.container.querySelector("[data-sidebar-control]")!;
    const sidebar = screen.container.querySelector("[data-app-sidebar]")!;
    const main = screen.container.querySelector("main")!;
    const trigger = sidebar.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]')!;

    expect(sidebar.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(main.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(getComputedStyle(trigger).getPropertyValue("-webkit-app-region")).toBe("no-drag");

    if ("navigation" in window && window.navigation) {
      const backButton = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Go back"]')!;
      const forwardButton = sidebar.querySelector<HTMLButtonElement>(
        'button[aria-label="Go forward"]',
      )!;
      expect(backButton.getBoundingClientRect().right).toBeLessThanOrEqual(
        forwardButton.getBoundingClientRect().left + 2,
      );
      expect(forwardButton.getBoundingClientRect().right).toBeLessThanOrEqual(
        trigger.getBoundingClientRect().left + 2,
      );
    }

    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");
    await userEvent.click(trigger);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
    await userEvent.click(trigger);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
  });

  // regression: #19079
  it("disables macOS window dragging in native fullscreen and restores it on exit", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    let setFullscreen: (fullscreen: boolean) => void;
    using _bridge = stubGlobal("desktopBridge", {
      getWindowFullscreenState: () => true,
      onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
        setFullscreen = listener;
        return () => {};
      },
      onMenuAction: () => () => {},
    });
    await using screen = await render(
      <AppSidebarLayout>
        <header className="drag-region" />
      </AppSidebarLayout>,
    );
    const titlebar = screen.getByRole("banner").element();
    const region = () => getComputedStyle(titlebar).getPropertyValue("-webkit-app-region");
    expect(region()).not.toBe("drag");
    await act(() => setFullscreen(false));
    expect(region()).toBe("drag");
  });

  it("blends the collapsed icon rail header into the canvas under macOS traffic lights and restores on expand or fullscreen", async () => {
    localStorage.setItem("chat_thread_sidebar_open", "false");
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    let setFullscreen: (fullscreen: boolean) => void;
    using _bridge = stubGlobal("desktopBridge", {
      getWindowFullscreenState: () => false,
      onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
        setFullscreen = listener;
        return () => {};
      },
      onMenuAction: () => () => {},
    });
    await using screen = await render(
      <AppSidebarLayout>
        <main className="bg-background">
          <header className="drag-region h-[var(--workspace-topbar-height)]" />
        </main>
      </AppSidebarLayout>,
    );

    const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
    const container = screen.container.querySelector<HTMLElement>(
      '[data-slot="sidebar-container"]',
    )!;
    const inner = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-inner"]')!;
    const rail = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
    const main = screen.container.querySelector<HTMLElement>("main")!;

    expect(wrapper.hasAttribute("data-macos-window-controls")).toBe(true);
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed");
    expect(getComputedStyle(container).borderRightWidth).toBe("0px");
    expect(inner.getBoundingClientRect().width).toBe(container.getBoundingClientRect().width);
    expect(getComputedStyle(container, "::after").opacity).toBe("1");
    expect(getComputedStyle(container, "::after").top).toBe("52px");
    expect(getComputedStyle(container, "::after").right).toBe("0px");
    expect(getComputedStyle(inner).backgroundColor).toBe(getComputedStyle(main).backgroundColor);
    expect(getComputedStyle(inner).backgroundImage).toBe("none");
    expect(getComputedStyle(rail).top).toBe("52px");

    await act(() => setFullscreen(true));
    expect(wrapper.hasAttribute("data-macos-window-controls")).toBe(false);
    await vi.waitFor(() => {
      expect(getComputedStyle(container).borderRightWidth).toBe("1px");
      expect(getComputedStyle(container).borderRightColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(container, "::after").opacity).toBe("0");
      expect(getComputedStyle(rail).top).toBe("0px");
    });

    await act(() => setFullscreen(false));
    expect(wrapper.hasAttribute("data-macos-window-controls")).toBe(true);
    await vi.waitFor(() => {
      expect(getComputedStyle(container).borderRightWidth).toBe("0px");
      expect(getComputedStyle(rail).top).toBe("52px");
    });

    // Named themes whose chrome differs from canvas (e.g. claude-desktop, artifact-wall,
    // t3-chat) must keep a 0px right border in the topbar so body's --app-chrome-background
    // cannot bleed through under macOS traffic lights, while ::after draws below 52px.
    {
      const hadDarkClass = document.documentElement.classList.contains("dark");
      using _restoreTheme = {
        [Symbol.dispose]() {
          document.documentElement.classList.toggle("dark", hadDarkClass);
          applyThemePalette("system", hadDarkClass ? "dark" : "light");
        },
      };
      document.documentElement.classList.remove("dark");
      applyThemePalette("claude-desktop", "light");
      expect(getComputedStyle(container).borderRightWidth).toBe("0px");
      expect(inner.getBoundingClientRect().width).toBe(container.getBoundingClientRect().width);
      expect(getComputedStyle(container, "::after").opacity).toBe("1");
      expect(getComputedStyle(container, "::after").top).toBe("52px");
      expect(getComputedStyle(container, "::after").backgroundImage).toContain("linear-gradient(");
      expect(getComputedStyle(container, "::after").backgroundImage).not.toBe("none");

      applyThemePalette("artifact-wall", "light");
      expect(getComputedStyle(container).borderRightWidth).toBe("0px");
      expect(getComputedStyle(container, "::after").opacity).toBe("1");
      expect(getComputedStyle(container, "::after").top).toBe("52px");

      document.documentElement.classList.add("dark");
      applyThemePalette("t3-chat", "dark");
      expect(getComputedStyle(container).borderRightWidth).toBe("0px");
      expect(getComputedStyle(container, "::after").opacity).toBe("1");
      expect(getComputedStyle(container, "::after").backgroundImage).toContain("linear-gradient(");
    }

    const floatingTrigger = screen.container.querySelector<HTMLButtonElement>(
      '[data-sidebar-control] [data-sidebar="trigger"]',
    )!;
    await userEvent.click(floatingTrigger);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
    const expandedRail = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
    await vi.waitFor(() => {
      expect(getComputedStyle(container).borderRightWidth).toBe("1px");
      expect(getComputedStyle(container).borderRightColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(container, "::after").opacity).toBe("0");
      expect(getComputedStyle(expandedRail).top).toBe("0px");
    });

    {
      const hadDarkClass = document.documentElement.classList.contains("dark");
      using _restoreTheme = {
        [Symbol.dispose]() {
          document.documentElement.classList.toggle("dark", hadDarkClass);
          applyThemePalette("system", hadDarkClass ? "dark" : "light");
        },
      };
      document.documentElement.classList.add("dark");
      applyThemePalette("t3-chat", "dark");
      expect(getComputedStyle(container).borderRightWidth).toBe("1px");
      expect(getComputedStyle(container).borderRightColor).not.toBe("rgba(0, 0, 0, 0)");
    }

    localStorage.removeItem("chat_thread_sidebar_open");
  });
});
