import { EnvironmentId } from "@t3tools/contracts";
import { act, useLayoutEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { LayoutChangeEvent } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarMenu, AppBarProps } from "../../../components/ui/AppBar.types";

const { controlSizing, filterLayout, windowDimensions } = vi.hoisted(() => ({
  controlSizing: { scale: 1, buttonSize: 48 },
  filterLayout: { current: null as ((event: LayoutChangeEvent) => void) | null },
  windowDimensions: { width: 390, height: 640, fontScale: 1 },
}));

vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Keyboard: { dismiss: vi.fn(), isVisible: () => false },
  View: ({
    children,
    className,
    onLayout,
  }: {
    children: ReactNode;
    className?: string;
    onLayout?: (event: LayoutChangeEvent) => void;
  }) => {
    useLayoutEffect(() => {
      if (!onLayout) return;
      filterLayout.current = onLayout;
      return () => {
        filterLayout.current = null;
      };
    }, [onLayout]);
    return <div className={className}>{children}</div>;
  },
  useWindowDimensions: () => windowDimensions,
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: (props: {
    data: ReadonlyArray<{ key: string | null; label: string }>;
    keyExtractor: (item: { key: string | null; label: string }) => string;
    renderItem: (info: { item: { key: string | null; label: string } }) => ReactNode;
    ListEmptyComponent: ReactNode;
  }) =>
    props.data.length === 0
      ? props.ListEmptyComponent
      : props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        )),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({}),
  useNavigationState: () => true,
}));
vi.mock("../../../lib/useUiTranslation", () => ({ useUiTranslation: () => (s: string) => s }));
vi.mock("../../keyboard/hardwareKeyboardCommands", () => ({ useHardwareKeyboardCommand() {} }));
vi.mock("./WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => null,
  useWorkspaceTabsSelector: () => true,
}));
vi.mock("./WorkspaceBrandTitle", () => ({ WorkspaceBrandTitle: () => null }));
vi.mock("../../home/WorkspaceConnectionTitle", () => ({
  WorkspaceConnectionTitle: ({ brand }: { brand: ReactNode }) => brand,
}));
vi.mock("../../../components/ui/AppBar", () => ({
  AppBar: ({ titleContent, search }: AppBarProps) =>
    search?.active ? (
      <input aria-label={search.accessibilityLabel} value={search.value} readOnly />
    ) : (
      <>
        {titleContent}
        <button onClick={search?.onOpen}>Search</button>
      </>
    ),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("reicon-react-native/icons/Check", () => ({
  default: () => <span data-icon="checkmark" />,
}));
vi.mock("reicon-react-native/icons/ChevronDown", () => ({
  default: () => <span data-icon="chevron.down" />,
}));
vi.mock("../../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colors: {} }),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => controlSizing,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../../components/ui/AndroidScreenHeader.android", () => ({
  AndroidHeaderMenuButton: ({ menu }: { menu: AppBarMenu }) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(!open)}>{menu.title}</button>
        {open
          ? menu.items.map((item) => (
              <button
                key={item.id}
                onClick={() => {
                  setOpen(false);
                  if ("onPress" in item) item.onPress();
                }}
              >
                {item.title}
              </button>
            ))
          : null}
      </>
    );
  },
}));
vi.mock("../../../components/ui/SearchField", () => ({
  SearchField: ({
    accessibilityLabel,
    onChangeText,
    value,
  }: {
    accessibilityLabel: string;
    onChangeText: (value: string) => void;
    value: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../../components/ui/NavigationRow", () => ({
  NavigationRow: ({
    title,
    accessibilityRole,
    accessibilityState,
    onPress,
  }: {
    title: string;
    accessibilityRole: string;
    accessibilityState: { checked: boolean };
    onPress: () => void;
  }) => (
    <button role={accessibilityRole} aria-checked={accessibilityState.checked} onClick={onPress}>
      {title}
    </button>
  ),
}));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({
    title,
    halfHeight,
    expanded,
    children,
    onClose,
  }: {
    title: string;
    halfHeight: boolean;
    expanded: boolean;
    children: ReactNode;
    onClose: () => void;
  }) => (
    <section
      aria-label={title}
      data-height={halfHeight ? "half" : expanded ? "expanded" : undefined}
      role="dialog"
    >
      <button onClick={onClose}>Close</button>
      {children}
    </section>
  ),
}));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));

import { WorkspaceListHeader } from "./WorkspaceListHeader.android";

const studio = EnvironmentId.make("all");
const longProject = "Project with a very long name for Android users on a narrow display";
const environments = [
  { environmentId: studio, label: "Studio" },
  ...Array.from({ length: 6 }, (_, index) => ({
    environmentId: EnvironmentId.make(`env-${index}`),
    label: `Other environment ${index}`,
  })),
];
const projects = [
  { key: "alpha", label: longProject },
  { key: "beta", label: "Beta" },
  { key: "remote", label: "Remote project" },
  ...Array.from({ length: 6 }, (_, index) => ({ key: `extra-${index}`, label: `Extra ${index}` })),
];

it("preserves other environments' project selections and searches picker rows independently", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  windowDimensions.fontScale = 1;
  const onProjectsChange = vi.fn();
  const onOpenEnvironments = vi.fn();
  const onArchive = vi.fn();
  function Probe() {
    const [environment, setEnvironment] = useState<EnvironmentId | null>(null);
    const [keys, setKeys] = useState<ReadonlyArray<string>>(["alpha", "remote"]);
    return (
      <WorkspaceListHeader
        accessibilityLabel="T3 Code, Threads"
        search={{
          value: "needle",
          placeholder: "Search",
          accessibilityLabel: "Search threads",
          onChangeText() {},
        }}
        onOpenEnvironments={onOpenEnvironments}
        homeActions={[{ id: "archive", title: "Archive", onPress: onArchive }]}
        selection={{
          environments,
          projects: environment === studio ? projects.slice(0, 2) : projects,
          selectedEnvironmentId: environment,
          selectedProjectKeys:
            environment === studio ? keys.filter((key) => key !== "remote") : keys,
          hiddenProjectKeys: environment === studio ? keys.filter((key) => key === "remote") : [],
          onEnvironmentChange: setEnvironment,
          onProjectsChange: (value) => {
            onProjectsChange(value);
            setKeys(value);
          },
        }}
      />
    );
  }
  const rootElement = document.createElement("div");
  const root = createRoot(rootElement);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<Probe />));
  const button = (label: string) => {
    const match = [...rootElement.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
    expect(match, label).toBeDefined();
    return match!;
  };
  const click = (label: string) => act(() => button(label).click());
  const sheet = () => rootElement.querySelector('[role="dialog"]');
  const type = (label: string, value: string) => {
    const input = rootElement.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    act(() => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  expect(rootElement.querySelector("input")?.value).toBe("needle");
  expect(rootElement.querySelectorAll('[data-icon="chevron.down"]')).toHaveLength(2);
  const filters = () => button("Filter threads by environment: All environments").parentElement!;
  const measureFilters = (width: number) =>
    act(() =>
      filterLayout.current?.({
        nativeEvent: { layout: { x: 0, y: 0, width, height: 48 } },
      } as LayoutChangeEvent),
    );
  expect(filters().classList.contains("flex-row")).toBe(true);
  measureFilters(244);
  expect(filters().classList.contains("flex-row")).toBe(false);
  measureFilters(310);
  expect(filters().classList.contains("flex-row")).toBe(true);
  controlSizing.scale = 1.25;
  act(() => root.render(<Probe />));
  expect(filters().classList.contains("flex-row")).toBe(false);
  controlSizing.scale = 1;
  click("Filter threads by environment: All environments");
  expect(sheet()?.getAttribute("data-height")).toBe("expanded");
  type("Search environments", "  STUDIO ");
  expect(sheet()?.querySelectorAll('[role="radio"]')).toHaveLength(1);
  click("Studio");
  expect(button("Filter threads by environment: Studio").textContent).toBe("Studio");
  click("Filter threads by project: " + longProject);
  expect(sheet()?.getAttribute("data-height")).toBe("half");
  expect(sheet()?.querySelector("input")).toBeNull();
  expect(button(longProject).getAttribute("aria-checked")).toBe("true");
  click("Beta");
  expect(button("Beta").getAttribute("aria-checked")).toBe("true");
  expect(onProjectsChange).not.toHaveBeenCalled();
  click("Done");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["alpha", "beta", "remote"]);
  expect(rootElement.querySelector('[role="dialog"]')).toBeNull();
  expect(rootElement.querySelector("input")?.value).toBe("needle");

  windowDimensions.fontScale = 2;
  click("Filter threads by project: 2 projects selected");
  expect(
    button("Filter threads by environment: Studio").parentElement?.classList.contains("flex-row"),
  ).toBe(false);
  expect(sheet()?.getAttribute("data-height")).toBe("expanded");
  expect(sheet()?.querySelector("input")).toBeNull();
  click("Clear selection");
  expect(button(longProject).getAttribute("aria-checked")).toBe("false");
  click("Close");
  expect(onProjectsChange).toHaveBeenCalledTimes(1);
  click("Filter threads by project: 2 projects selected");
  expect(button(longProject).getAttribute("aria-checked")).toBe("true");
  click("Clear selection");
  click("Done");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["remote"]);
  expect(button("Filter threads by project: All projects").textContent).toBe("All projects");
  click("Filter threads by environment: Studio");
  click("All environments");
  expect(button("Filter threads by project: Remote project").textContent).toBe("Remote project");
  click("Filter threads by project: Remote project");
  type("Search projects", "unknown");
  expect(sheet()?.textContent).toContain("No matching projects");
  type("Search projects", "beta");
  expect(sheet()?.querySelectorAll('[role="checkbox"]')).toHaveLength(1);
  click("Beta");
  click("Done");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["beta", "remote"]);

  click("More actions");
  click("Manage environments");
  click("More actions");
  click("Archive");
  expect(onOpenEnvironments).toHaveBeenCalledOnce();
  expect(onArchive).toHaveBeenCalledOnce();
});
