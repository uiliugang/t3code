import { EnvironmentId } from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { AndroidAnchoredMenuProps } from "../../../components/ui/AndroidAnchoredMenu.android";
import type { AppBarMenu, AppBarProps } from "../../../components/ui/AppBar.types";

vi.mock("react-native", () => ({
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  Keyboard: { dismiss: vi.fn(), isVisible: () => false },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
vi.mock("../../../components/ui/AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: ({
    actions,
    children,
    accessibilityLabel,
    onPressAction,
  }: AndroidAnchoredMenuProps) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button aria-label={accessibilityLabel} onClick={() => setOpen(!open)}>
          {typeof children === "function" ? null : children}
        </button>
        {open
          ? actions.map((action) => (
              <button
                key={action.id}
                onClick={() => {
                  setOpen(false);
                  onPressAction?.({ nativeEvent: { event: action.id! } } as Parameters<
                    NonNullable<AndroidAnchoredMenuProps["onPressAction"]>
                  >[0]);
                }}
              >
                {action.title}
              </button>
            ))
          : null}
      </>
    );
  },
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
    children,
    onClose,
  }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
  }) => (
    <section aria-label={title} role="dialog">
      <button onClick={onClose}>Close</button>
      {children}
    </section>
  ),
}));
vi.mock("../../../components/ui/WorkspaceAppBar.android", () => ({
  WorkspaceAppBarScope: ({ children }: { children: ReactNode }) => children,
}));

import { WorkspaceListHeader } from "./WorkspaceListHeader.android";

const studio = EnvironmentId.make("all");
const longProject = "Project with a very long name for Android users on a narrow display";
const environments = [{ environmentId: studio, label: "Studio" }];
const projects = [
  { key: "alpha", label: longProject },
  { key: "beta", label: "Beta" },
];

it("keeps direct scope controls and overflow available while searching", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const onProjectsChange = vi.fn();
  const onOpenEnvironments = vi.fn();
  const onArchive = vi.fn();
  function Probe() {
    const [environment, setEnvironment] = useState<EnvironmentId | null>(null);
    const [keys, setKeys] = useState<ReadonlyArray<string>>(["alpha"]);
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
          projects,
          selectedEnvironmentId: environment,
          selectedProjectKeys: keys,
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

  expect(rootElement.querySelector("input")?.value).toBe("needle");
  expect(rootElement.querySelectorAll('[data-icon="chevron.down"]')).toHaveLength(2);
  click("Filter threads by environment: All environments");
  click("Studio");
  expect(button("Filter threads by environment: Studio").textContent).toBe("Studio");
  click("Filter threads by project: " + longProject);
  expect(button(longProject).getAttribute("aria-checked")).toBe("true");
  click("Beta");
  expect(button("Beta").getAttribute("aria-checked")).toBe("true");
  expect(onProjectsChange).not.toHaveBeenCalled();
  click("Done");
  expect(onProjectsChange).toHaveBeenLastCalledWith(["alpha", "beta"]);
  expect(rootElement.querySelector('[role="dialog"]')).toBeNull();
  expect(rootElement.querySelector("input")?.value).toBe("needle");

  click("Filter threads by project: 2 projects selected");
  click("Reset all");
  expect(button(longProject).getAttribute("aria-checked")).toBe("false");
  click("Close");
  expect(onProjectsChange).toHaveBeenCalledTimes(1);
  click("Filter threads by project: 2 projects selected");
  expect(button(longProject).getAttribute("aria-checked")).toBe("true");
  click("Reset all");
  click("Done");
  expect(onProjectsChange).toHaveBeenLastCalledWith([]);
  expect(button("Filter threads by project: All projects").textContent).toBe("All projects");

  click("More actions");
  click("Manage environments");
  click("More actions");
  click("Archive");
  expect(onOpenEnvironments).toHaveBeenCalledOnce();
  expect(onArchive).toHaveBeenCalledOnce();
});
