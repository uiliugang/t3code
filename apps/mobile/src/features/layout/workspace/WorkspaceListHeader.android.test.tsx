import { EnvironmentId } from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarMenu, AppBarProps } from "../../../components/ui/AppBar.types";

const { windowDimensions, searchHistoryMenu } = vi.hoisted(() => ({
  windowDimensions: { width: 390, height: 640, fontScale: 1 },
  searchHistoryMenu: {
    current: null as null | {
      readonly title: string;
      readonly icon: string;
      readonly items: ReadonlyArray<{ readonly id: string; readonly title: string }>;
    },
  },
}));

vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Keyboard: { dismiss: vi.fn(), isVisible: () => false },
  View: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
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
vi.mock("../../home/useThreadSearchHistory", () => ({
  useThreadSearchHistory: () => ({ remember: vi.fn(), menu: searchHistoryMenu.current }),
}));
vi.mock("../../../components/ui/AppBar", () => ({
  AppBar: ({ titleContent, search, trailing }: AppBarProps) =>
    search?.active ? (
      <>
        <input aria-label={search.accessibilityLabel} value={search.value} readOnly />
        {search.trailing}
      </>
    ) : (
      <>
        {titleContent}
        <button onClick={search?.onOpen}>Search</button>
        {trailing}
      </>
    ),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("reicon-react-native/icons/ChevronDown", () => ({
  default: () => <span data-icon="chevron.down" />,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-icon={name} />,
}));
vi.mock("../../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colors: {} }),
}));
vi.mock("../../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, buttonSize: 48 }),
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
vi.mock("../../../components/ui/AndroidSearchableScopeSheet.android", () => ({
  AndroidSearchableScopeSheet: ({
    title,
    options,
    onSelect,
    onClose,
  }: {
    title: string;
    options: ReadonlyArray<{ id: string; title: string; subtitle?: string; selected: boolean }>;
    onSelect: (id: string) => void;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={title}>
      {options.map((option) => (
        <button
          key={option.id}
          aria-label={option.title}
          aria-checked={option.selected}
          onClick={() => {
            onSelect(option.id);
            onClose();
          }}
        >
          {option.title}
          {option.subtitle ? <span>{option.subtitle}</span> : null}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../../components/ui/AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: ({
    actions,
    onPressAction,
    keepOpen,
    title,
    children,
  }: {
    actions: ReadonlyArray<{
      id?: string;
      title: string;
      subtitle?: string;
      state?: "on" | "off";
      attributes?: { disabled?: boolean };
    }>;
    onPressAction?: (event: { nativeEvent: { event: string } }) => void;
    keepOpen?: (action: { id?: string }) => boolean;
    title?: string;
    children: ReactNode | ((open: () => void, expanded: boolean) => ReactNode);
  }) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        {typeof children === "function" ? children(() => setOpen(true), open) : children}
        {open ? (
          <div role="menu" aria-label={title}>
            {actions.map((action, index) => (
              <button
                key={action.id ?? index}
                aria-label={action.title}
                disabled={action.attributes?.disabled}
                aria-checked={action.state === "on"}
                onClick={() => {
                  if (!(keepOpen?.(action) ?? false)) setOpen(false);
                  onPressAction?.({ nativeEvent: { event: action.id ?? "" } });
                }}
              >
                {action.title}
                {action.subtitle ? <span>{action.subtitle}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
      </>
    );
  },
}));

import { WorkspaceListHeader } from "./WorkspaceListHeader.android";

const studio = EnvironmentId.make("all");
const studioUrl = "http://127.0.0.1:25874/";
const longProject = "Project with a very long name for Android users on a narrow display";
const environments = [
  { environmentId: studio, label: "Studio", displayUrl: studioUrl },
  {
    environmentId: EnvironmentId.make("studio-copy"),
    label: "Studio",
    displayUrl: "http://10.0.2.2:15236/",
  },
  ...Array.from({ length: 5 }, (_, index) => ({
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

it("applies environment and project scopes from anchored menus", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  windowDimensions.fontScale = 1;
  const onProjectsChange = vi.fn();
  const onOpenEnvironments = vi.fn();
  const onOpenSettings = vi.fn();
  const onArchive = vi.fn();
  function Probe({
    searching,
    envList = environments,
  }: {
    searching: boolean;
    envList?: ReadonlyArray<(typeof environments)[number]>;
  }) {
    const [environment, setEnvironment] = useState<EnvironmentId | null>(null);
    const [keys, setKeys] = useState<ReadonlyArray<string>>(["alpha", "remote"]);
    return (
      <WorkspaceListHeader
        accessibilityLabel="T3 Code, Threads"
        search={{
          value: searching ? "needle" : "",
          placeholder: "Search",
          accessibilityLabel: "Search threads",
          onChangeText() {},
        }}
        onOpenEnvironments={onOpenEnvironments}
        onOpenSettings={onOpenSettings}
        homeActions={[{ id: "archive", title: "Archive", onPress: onArchive }]}
        selection={{
          environments: envList,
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
  act(() => root.render(<Probe searching={false} />));
  const button = (label: string) => {
    const match = [...rootElement.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
    expect(match, label).toBeDefined();
    return match!;
  };
  const click = (label: string) => act(() => button(label).click());
  const menu = () => rootElement.querySelector('[role="menu"]');
  const menuButton = (label: string) => {
    const match = [...(menu()?.querySelectorAll("button") ?? [])].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
    expect(match, label).toBeDefined();
    return match!;
  };
  const clickInMenu = (label: string) => act(() => menuButton(label).click());

  expect(rootElement.querySelectorAll('[data-icon="chevron.down"]')).toHaveLength(2);
  expect(rootElement.textContent).not.toContain("Threads");
  expect(button("Filter threads by environment: All environments").textContent).toBe("Environment");
  expect(button("Filter threads by project: 2 projects selected").textContent).toBe("2 projects");
  expect([...rootElement.querySelectorAll("button")].slice(-2)).toEqual([
    button("Search"),
    button("More actions"),
  ]);
  act(() => root.render(<Probe searching />));
  expect(rootElement.querySelector("input")?.value).toBe("needle");
  expect(
    button("Filter threads by environment: All environments").querySelector(
      '[data-icon="desktopcomputer"]',
    ),
  ).not.toBeNull();
  expect(
    button("Filter threads by project: 2 projects selected").querySelector('[data-icon="folder"]'),
  ).not.toBeNull();

  click("Filter threads by environment: All environments");
  expect(menu()?.getAttribute("aria-label")).toBe("Filter environments");
  expect(menu()?.textContent).toContain(studioUrl);
  expect(menu()?.querySelectorAll("button")).toHaveLength(environments.length + 1);
  clickInMenu("Studio");
  expect(menu()).toBeNull();
  button("Filter threads by environment: Studio");

  click("Filter threads by project: " + longProject);
  expect(menu()?.getAttribute("aria-label")).toBe("Filter projects");
  expect(menu()?.textContent).not.toContain("Done");
  expect(menuButton(longProject).getAttribute("aria-checked")).toBe("true");
  expect(menuButton("Beta").getAttribute("aria-checked")).toBe("false");
  clickInMenu("Beta");
  expect(menu()).not.toBeNull();
  expect(menuButton("Beta").getAttribute("aria-checked")).toBe("true");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["alpha", "beta", "remote"]);
  expect(rootElement.querySelector("input")?.value).toBe("needle");

  clickInMenu("All projects");
  expect(menu()).toBeNull();
  expect(onProjectsChange).toHaveBeenLastCalledWith(["remote"]);
  button("Filter threads by project: All projects");

  click("Filter threads by environment: Studio");
  clickInMenu("All environments");
  button("Filter threads by project: Remote project");
  click("Filter threads by project: Remote project");
  clickInMenu("Beta");
  expect(menu()).not.toBeNull();
  expect(onProjectsChange).toHaveBeenLastCalledWith(["beta", "remote"]);
  clickInMenu("Beta");
  expect(menu()).not.toBeNull();
  expect(onProjectsChange).toHaveBeenLastCalledWith(["remote"]);

  click("More actions");
  click("Manage environments");
  click("More actions");
  click("Archive");
  click("More actions");
  click("Settings");
  expect(onOpenEnvironments).toHaveBeenCalledOnce();
  expect(onArchive).toHaveBeenCalledOnce();
  expect(onOpenSettings).toHaveBeenCalledOnce();

  // Over 8 total environment entries switches from dropdown menu to searchable sheet.
  const manyEnvironments = [
    ...environments,
    { environmentId: EnvironmentId.make("env-extra"), label: "Extra env" },
  ];
  act(() => root.render(<Probe searching={false} envList={manyEnvironments} />));
  click("Filter threads by environment: All environments");
  expect(menu()).toBeNull();
  const dialog = rootElement.querySelector('[role="dialog"]');
  expect(dialog?.getAttribute("aria-label")).toBe("Filter environments");
  expect(dialog?.querySelectorAll("button")).toHaveLength(manyEnvironments.length + 1);
  act(() => {
    const target = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (item) => item.getAttribute("aria-label") === "Extra env",
    );
    target!.click();
  });
  expect(rootElement.querySelector('[role="dialog"]')).toBeNull();
  expect(button("Filter threads by environment: Extra env").textContent).toBe("Extra env");
});

it("reaches recent searches from the More menu without a filter menu", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  windowDimensions.fontScale = 1;
  // The fork's callers pass no filter, so recent searches must live in the overflow instead.
  searchHistoryMenu.current = {
    title: "Recent searches",
    icon: "clock",
    items: [{ id: "search:needle", title: "needle" }],
  };
  using _history = {
    [Symbol.dispose]: () => {
      searchHistoryMenu.current = null;
    },
  };
  const rootElement = document.createElement("div");
  const root = createRoot(rootElement);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <WorkspaceListHeader
        accessibilityLabel="T3 Code, Threads"
        search={{
          value: "",
          placeholder: "Search",
          accessibilityLabel: "Search threads",
          onChangeText() {},
        }}
        onOpenEnvironments={() => {}}
        selection={{
          environments,
          projects,
          selectedEnvironmentId: null,
          selectedProjectKeys: [],
          hiddenProjectKeys: [],
          onEnvironmentChange() {},
          onProjectsChange() {},
        }}
      />,
    ),
  );
  const button = (label: string) =>
    [...rootElement.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
  act(() => button("More actions")?.click());
  expect(button("Recent searches")).toBeDefined();
});
