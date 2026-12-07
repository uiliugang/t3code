import { EnvironmentId, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    availableTargets: [] as SettingsTarget[],
    selectedTargets: [] as SettingsTarget[],
    writeSettings: vi.fn(async () => undefined),
    toggleEnvironment: vi.fn(),
    selectAll: vi.fn(),
  },
}));

const target = (environmentId: string, label: string, settings: object) =>
  ({
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    connection: { phase: "connected" },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
      environment: { label },
    },
  }) as unknown as SettingsTarget;

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@legendapp/list/react-native", () => ({ LegendList: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    defaultValue,
    placeholder,
    editable,
  }: {
    accessibilityLabel?: string;
    defaultValue?: string;
    placeholder?: string;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      defaultValue={defaultValue}
      placeholder={placeholder}
      disabled={editable === false}
      readOnly
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    onPress,
  }: {
    label: ReactNode;
    selected?: boolean;
    onPress?: () => void;
  }) => (
    <button data-row="choice" data-selected={String(selected)} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    onPress,
  }: {
    label: ReactNode;
    description?: ReactNode;
    onPress?: () => void;
  }) => (
    <button data-row="list" onClick={onPress}>
      {label}: {description}
    </button>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/SelectionRow", () => ({
  SelectionRow: ({ title, onPress }: { title: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{title}</button>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/cn", () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(" ") }));
vi.mock("../../lib/modelOptions", () => ({ buildModelOptions: () => [] }));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: (environmentId: string | null) =>
    environmentId === null ? null : { settings: {} },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateWechat: { permissionAtom: () => "mock" },
    ensureBot: { permissionAtom: () => "mock" },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (targets: readonly SettingsTarget[]) =>
    new Set(targets.map((entry) => entry.environmentId)),
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../bot/BotPetIcon", () => ({ BotPetIcon: () => null }));
vi.mock("./appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeVariables: { "--color-primary": "#000", "--color-icon": "#111" },
  }),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({
    title,
    subtitle,
    menus,
    children,
  }: {
    title: string;
    subtitle?: string | null;
    menus?: ReadonlyArray<{
      readonly title: string;
      readonly icon: string;
      readonly items: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly subtitle?: string;
        readonly selected?: boolean;
        readonly onPress: () => void;
      }>;
    }>;
    children?: ReactNode;
  }) => (
    <div>
      <div data-testid="settings-title">{title}</div>
      <div data-testid="settings-subtitle">{subtitle ?? ""}</div>
      <div data-testid="settings-menus">
        {(menus ?? []).map((menu) => (
          <div key={menu.title} data-menu-title={menu.title} data-menu-icon={menu.icon}>
            {menu.items.map((item) => (
              <button
                key={item.id}
                data-menu-item={item.id}
                data-menu-subtitle={item.subtitle}
                data-selected={String(item.selected)}
                onClick={item.onPress}
              >
                {item.title}
              </button>
            ))}
          </div>
        ))}
      </div>
      {children}
    </div>
  ),
}));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({ label, value }: { label: ReactNode; value?: boolean }) => (
    <div data-row="switch" data-value={String(value)}>
      {label}
    </div>
  ),
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    availableTargets: mocks.availableTargets,
    selectedTargets: mocks.selectedTargets,
    toggleEnvironment: mocks.toggleEnvironment,
    selectAll: mocks.selectAll,
  }),
}));
vi.mock("./useSettingsWriter", () => ({ useSettingsWriter: () => mocks.writeSettings }));

import { resolveBotSettingsTarget, SettingsBotRouteScreen } from "./SettingsBotRouteScreen";

const machineA = target("a", "Machine A", {
  botEnabled: true,
  botName: "Alpha",
  botModelSelection: { instanceId: "codex", model: "model-a" },
  botActivityWindow: "1h",
  botGlobalSupervision: true,
});
const machineB = target("b", "Machine B", {
  botEnabled: true,
  botName: "Beta",
  botActivityWindow: "24h",
  botGlobalSupervision: false,
});
const machineC = target("c", "Machine C", {
  botEnabled: false,
  botName: "Gamma",
});

const id = (value: string) => EnvironmentId.make(value);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.availableTargets = [];
  mocks.selectedTargets = [];
  mocks.writeSettings.mockClear();
  mocks.toggleEnvironment.mockClear();
  mocks.selectAll.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
});

const renderScreen = (environmentId?: string) =>
  act(() =>
    root.render(
      <SettingsBotRouteScreen
        route={
          {
            key: "settings-bot",
            name: "SettingsBot",
            params: environmentId === undefined ? undefined : { environmentId: id(environmentId) },
          } as never
        }
      />,
    ),
  );

const text = (testId: string) =>
  (container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "").trim();
const menuButtons = () => [...container.querySelectorAll<HTMLButtonElement>("[data-menu-item]")];
const buttonByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  );

describe("resolveBotSettingsTarget", () => {
  it("prefers a manual choice, then the route, then a single filter selection, then Bot-enabled", () => {
    const resolved = (input: {
      readonly selectedEnvironmentId?: EnvironmentId;
      readonly routeEnvironmentId?: EnvironmentId;
      readonly filterSelectedTargets?: readonly SettingsTarget[];
    }) =>
      resolveBotSettingsTarget({
        availableTargets: [machineA, machineB],
        filterSelectedTargets: input.filterSelectedTargets ?? [],
        selectedEnvironmentId: input.selectedEnvironmentId,
        routeEnvironmentId: input.routeEnvironmentId,
      })?.environmentId;

    expect(resolved({ selectedEnvironmentId: id("b"), routeEnvironmentId: id("a") })).toBe(id("b"));
    expect(resolved({ routeEnvironmentId: id("b") })).toBe(id("b"));
    expect(resolved({ filterSelectedTargets: [machineB] })).toBe(id("b"));
    expect(resolved({})).toBe(id("a"));
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineC],
        filterSelectedTargets: [],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("c"));
    expect(
      resolveBotSettingsTarget({
        availableTargets: [],
        filterSelectedTargets: [],
        selectedEnvironmentId: id("a"),
        routeEnvironmentId: id("b"),
      }),
    ).toBeNull();
  });
});

describe("SettingsBotRouteScreen", () => {
  it("shows only the routed environment's settings and never a mixed value", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    expect(text("settings-title")).toBe("Alpha");
    expect(text("settings-subtitle")).toBe("Machine A");
    expect(container.textContent).not.toContain("Mixed");
    expect(container.textContent).toContain("model-a");
    expect(container.textContent).toContain("Last hour");
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('[data-row="choice"]')].map((row) => ({
        label: row.textContent?.trim(),
        selected: row.dataset.selected,
      })),
    ).toEqual([
      { label: "Supervise all active threads", selected: "true" },
      { label: "Only threads I @-mention", selected: "false" },
    ]);
  });

  it("shows a single-select environment menu and switches the page without touching the filter", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    const menu = container.querySelector("[data-menu-title]");
    expect(menu?.getAttribute("data-menu-title")).toBe("Environments");
    expect(menu?.getAttribute("data-menu-icon")).toBe("server.rack");
    expect(container.textContent).not.toContain("Projects");
    expect(
      menuButtons().map((button) => ({
        label: button.textContent?.trim(),
        subtitle: button.dataset.menuSubtitle,
        selected: button.dataset.selected,
      })),
    ).toEqual([
      { label: "Machine A", subtitle: "Alpha", selected: "true" },
      { label: "Machine B", subtitle: "Beta", selected: "false" },
    ]);

    act(() => buttonByLabel("Machine B")!.click());

    expect(text("settings-title")).toBe("Beta");
    expect(text("settings-subtitle")).toBe("Machine B");
    expect(buttonByLabel("Machine B")!.dataset.selected).toBe("true");
    expect(mocks.toggleEnvironment).not.toHaveBeenCalled();
    expect(mocks.selectAll).not.toHaveBeenCalled();
  });

  it("hides the environment switcher for a single connected environment", () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    expect(menuButtons()).toEqual([]);
    expect(text("settings-title")).toBe("Alpha");
  });

  it("falls back to another environment when the routed one disconnects", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Alpha");

    mocks.availableTargets = [machineB];
    mocks.selectedTargets = [machineB];
    act(() =>
      root.render(
        <SettingsBotRouteScreen
          route={
            {
              key: "settings-bot",
              name: "SettingsBot",
              params: { environmentId: id("a") },
            } as never
          }
        />,
      ),
    );

    expect(text("settings-title")).toBe("Beta");
    expect(text("settings-subtitle")).toBe("Machine B");
  });

  it("shows an empty state when no environment is connected", () => {
    renderScreen();

    expect(container.textContent).toContain("Connect an environment first.");
    expect(menuButtons()).toEqual([]);
  });
});
