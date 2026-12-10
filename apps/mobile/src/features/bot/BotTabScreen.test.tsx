import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    environments: [] as ReadonlyArray<{ environmentId: string; connectionState: string }>,
    serverConfigs: new Map<
      string,
      { settings: Record<string, unknown>; environment: { label: string } }
    >(),
    dispatch: vi.fn(),
    navigate: vi.fn(),
    preferredEnvironmentId: null as string | null,
    workspaceEnvironmentId: undefined as string | null | undefined,
    setPreferredBotEnvironmentId: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => false,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: mocks.dispatch, navigate: mocks.navigate }),
  StackActions: {
    push: (name: string, params?: object) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("../../native/v5-workspace-context", async () => {
  const { createContext } = await import("react");
  return { NativeWorkspaceTabActivityContext: createContext({ headerOnly: true, active: true }) };
});
vi.mock("../../state/use-thread-selection", async () => {
  const { createContext } = await import("react");
  return { ThreadSelectionOverrideContext: createContext(null) };
});
vi.mock("../../state/bot", () => {
  const targets = () =>
    mocks.environments
      .filter((environment) => environment.connectionState === "connected")
      .flatMap((environment) => {
        const config = mocks.serverConfigs.get(environment.environmentId);
        return config?.settings.botEnabled === true
          ? [
              {
                environmentId: environment.environmentId,
                label: config.environment.label,
                settings: config.settings,
              },
            ]
          : [];
      });
  const activeTarget = () => {
    const all = targets();
    return (
      (mocks.preferredEnvironmentId !== null
        ? all.find((target) => target.environmentId === mocks.preferredEnvironmentId)
        : undefined) ??
      all[0] ??
      null
    );
  };
  return {
    useActiveBotTargets: targets,
    useActiveBotTarget: activeTarget,
    useActiveBotName: () => {
      const name = activeTarget()?.settings.botName;
      return typeof name === "string" ? name : "Bot";
    },
    usePreferredBotEnvironmentId: () => mocks.preferredEnvironmentId,
    useWorkspaceBotEnvironmentId: () => mocks.workspaceEnvironmentId,
    useBotEnvironmentSnapshot: (environmentId: string | null) => {
      if (environmentId === null) return null;
      const environment = mocks.environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      return {
        present: environment !== undefined,
        connectionState: environment?.connectionState ?? null,
        config: mocks.serverConfigs.get(environmentId),
      };
    },
    setPreferredBotEnvironmentId: (environmentId: string | null) => {
      mocks.preferredEnvironmentId = environmentId;
      mocks.setPreferredBotEnvironmentId(environmentId);
    },
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    ensureBot: { permissionAtom: () => "ensure-bot" },
    mutateWechat: { permissionAtom: () => "mutate-wechat" },
    wechat: () => "wechat",
  },
}));
vi.mock("../../state/entities", () => ({ useQuietThreadShell: () => null }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => () => {},
}));
vi.mock("../threads/ThreadRouteScreen", () => ({ ThreadRouteScreen: () => null }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: () => null }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({
    title,
    subtitle,
    actions,
    menus,
  }: {
    title: string;
    subtitle?: string | null;
    actions?: ReadonlyArray<{ accessibilityLabel: string; onPress: () => void }>;
    menus?: ReadonlyArray<{
      title: string;
      items: ReadonlyArray<
        | { id: string; title: string; onPress: () => void }
        | { id: string; title: string; items: ReadonlyArray<unknown> }
      >;
    }>;
  }) => (
    <div>
      <span data-testid="appbar-title">{title}</span>
      <span data-testid="appbar-subtitle">{subtitle ?? ""}</span>
      {(actions ?? []).map((action) => (
        <button
          key={action.accessibilityLabel}
          aria-label={action.accessibilityLabel}
          onClick={action.onPress}
        >
          {action.accessibilityLabel}
        </button>
      ))}
      {(menus ?? []).map((menu) => (
        <div key={menu.title} data-testid={`menu-${menu.title}`}>
          {menu.items.map((item) =>
            "items" in item ? null : (
              <button key={item.id} aria-label={item.title} onClick={item.onPress}>
                {item.title}
              </button>
            ),
          )}
        </div>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import { BotRouteScreen } from "./BotTabScreen";

const renderScreen = (environmentId?: string) =>
  act(() =>
    root.render(
      <BotRouteScreen
        route={
          {
            params: environmentId === undefined ? undefined : { environmentId },
          } as never
        }
      />,
    ),
  );

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.dispatch.mockClear();
  mocks.setPreferredBotEnvironmentId.mockClear();
  mocks.preferredEnvironmentId = null;
  mocks.workspaceEnvironmentId = undefined;
  mocks.environments = [];
  mocks.serverConfigs.clear();
});
afterEach(() => {
  act(() => root.unmount());
});

const settingsButton = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Bot settings"]');
const supervisionButton = () =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Supervision"]');

it("opens the Bot settings page for the active environment", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => settingsButton()!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsBot", params: { environmentId: "env" } },
  });
});

it("pushes the supervision route from the header-only Bot tab", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Bot" },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => supervisionButton()!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: {
      name: "BotSupervision",
      params: { environmentId: "env", botName: "Bot" },
    },
  });
});

it("hides the supervision entry when no Bot environment is enabled", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
    environment: { label: "Machine" },
  });

  renderScreen();

  expect(supervisionButton()).toBeNull();
  expect(settingsButton()).not.toBeNull();
});

it("pushes Bot settings without an environment when no Bot is enabled", () => {
  mocks.environments = [{ environmentId: "env", connectionState: "connected" }];
  mocks.serverConfigs.set("env", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
    environment: { label: "Machine" },
  });

  renderScreen();
  act(() => settingsButton()!.click());

  expect(mocks.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsBot", params: { environmentId: undefined } },
  });
});

it("opens on the preferred environment and switches it from the environment menu", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "connected" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Alpha" },
    environment: { label: "Machine A" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "Beta" },
    environment: { label: "Machine B" },
  });

  mocks.preferredEnvironmentId = "env-b";
  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("Beta");

  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Machine A"]')!.click());
  expect(mocks.setPreferredBotEnvironmentId).toHaveBeenCalledWith("env-a");
});

it("stays on the open Bot environment when it reconnects or another host comes online", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connecting" },
    { environmentId: "env-b", connectionState: "connected" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });

  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");

  // Gmac finishes connecting while Gmac Air briefly drops offline: BotRouteScreen stays on 七喜
  // and keeps naming its host instead of flashing the subtitle away.
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");
  expect(container.querySelector('[data-testid="appbar-subtitle"]')?.textContent).toBe("Gmac Air");
});

it("opens the online Bot from the tab when the remembered environment is offline", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });
  // The remembered host lingers after leaving Bot, but the tab entry has no route parameter.
  mocks.preferredEnvironmentId = "env-b";

  renderScreen();
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("哈基米");
});

it("opens on the explicitly requested Bot environment even if it is temporarily offline", () => {
  mocks.environments = [
    { environmentId: "env-a", connectionState: "connected" },
    { environmentId: "env-b", connectionState: "offline" },
  ];
  mocks.serverConfigs.set("env-a", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
    environment: { label: "Gmac" },
  });
  mocks.serverConfigs.set("env-b", {
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
    environment: { label: "Gmac Air" },
  });
  mocks.preferredEnvironmentId = "env-b";

  renderScreen("env-b");
  expect(container.querySelector('[data-testid="appbar-title"]')?.textContent).toBe("七喜");
});
