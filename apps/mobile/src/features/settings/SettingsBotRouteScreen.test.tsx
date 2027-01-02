import {
  BOT_PET_PACK_STATES,
  CustomBotPetId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type BotPetPackManifest,
  type BotPetStyle,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    availableTargets: [] as SettingsTarget[],
    selectedTargets: [] as SettingsTarget[],
    devicePetStyleOverride: null as BotPetStyle | null,
    devicePetStyleOverridesByEnv: {} as Readonly<Record<string, BotPetStyle>>,
    supportsBotPets: false,
    writableEnvironmentIds: null as ReadonlySet<EnvironmentId> | null,
    activeEnvPetIds: new Set<CustomBotPetId>(),
    customPets: [] as ReadonlyArray<BotPetPackManifest>,
    sourceEnvIdByPetId: new Map<CustomBotPetId, EnvironmentId>(),
    customPetSyncCounts: new Map<
      CustomBotPetId,
      { readonly syncedCount: number; readonly totalCapableCount: number }
    >(),
    ensureBot: vi.fn(async () => ({
      _tag: "Success" as const,
      value: { threadId: "thread:ensured-bot" },
    })),
    upsertCustomPet: vi.fn(async (input: { readonly input: { readonly id: CustomBotPetId } }) => ({
      _tag: "Success" as const,
      value: { id: input.input.id },
    })),
    fetchCustomPetPack: vi.fn(async () => null as unknown),
    removeCustomPet: vi.fn(async () => ({ _tag: "Success" as const, value: {} })),
    reconcileCustomPets: vi.fn(async () => ({ _tag: "Success" as const, value: {} })),
    dispatch: vi.fn(),
    existingComposerDraftText: "",
    appendComposerDraftText: vi.fn(),
    savePreferences: vi.fn(async (_patch: Record<string, unknown>) => ({ _tag: "Success" })),
    writeSettings: vi.fn(
      async (
        _targets: unknown,
        _writes: readonly {
          readonly environmentId: EnvironmentId;
          readonly patch: Record<string, unknown>;
        }[],
      ) => undefined,
    ),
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
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Image: ({ source }: { source?: { readonly uri?: string } }) => (
    <img src={source?.uri ?? ""} alt="" />
  ),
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
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    data,
    renderItem,
    keyExtractor,
  }: {
    data?: ReadonlyArray<unknown>;
    renderItem?: (info: { readonly item: unknown; readonly index: number }) => ReactNode;
    keyExtractor?: (item: unknown) => string;
  }) => (
    <div>
      {(data ?? []).map((item, index) => (
        <div key={keyExtractor ? keyExtractor(item) : index}>{renderItem?.({ item, index })}</div>
      ))}
    </div>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: vi.fn((name: string, params?: unknown) => ({ type: "PUSH", name, params })),
  },
  useNavigation: () => ({ navigate: vi.fn(), dispatch: mocks.dispatch }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    defaultValue,
    value,
    editable,
    onChangeText,
    onEndEditing,
  }: {
    accessibilityLabel?: string;
    defaultValue?: string;
    value?: string;
    editable?: boolean;
    onChangeText?: (value: string) => void;
    onEndEditing?: () => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      {...(value === undefined ? { defaultValue } : { value })}
      disabled={editable === false}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
      onBlur={() => onEndEditing?.()}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    label: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: vi.fn((req: { readonly onConfirm?: () => void }) => req.onConfirm?.()),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    disabled,
    onPress,
  }: {
    label: ReactNode;
    selected?: boolean;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      data-row="choice"
      data-selected={String(selected)}
      disabled={disabled}
      onClick={onPress}
    >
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
  Sheet: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div data-sheet-title={title}>{children}</div>
  ),
}));
vi.mock("../../lib/modelOptions", () => ({
  buildModelOptions: () => [
    {
      key: "codex:model-one",
      label: "Model One",
      providerLabel: "Codex",
      selection: { instanceId: "codex", model: "model-one" },
      isUnavailable: false,
      isHidden: false,
    },
  ],
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../state/bot", () => ({
  botPreferencesSaveCommand: { kind: "saveMobilePreferences" },
  setPreferredBotEnvironmentId: vi.fn(),
  useBotPetStyleOverride: () => mocks.devicePetStyleOverride,
  useBotPetStyleOverridesByEnv: () => mocks.devicePetStyleOverridesByEnv,
}));
vi.mock("../../state/botPets", () => ({
  useMergedBotPetCatalog: () => ({
    activePacks: mocks.customPets,
    allPacks: mocks.customPets,
    activeById: new Map(mocks.customPets.map((pack) => [pack.id, pack])),
    sourceEnvIdByPetId: mocks.sourceEnvIdByPetId,
    sourceEnvIdByDigest: new Map(),
  }),
  useCustomBotPetSyncCounts: () => mocks.customPetSyncCounts,
  useEnvironmentBotPetIds: () => mocks.activeEnvPetIds,
  useFetchCustomBotPetPack: () => mocks.fetchCustomPetPack,
  useEnvironmentSupportsBotPets: () => mocks.supportsBotPets,
  useBotPetActions: () => ({
    upsert: mocks.upsertCustomPet,
    remove: mocks.removeCustomPet,
    reconcileConnected: mocks.reconcileCustomPets,
  }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: (...args: unknown[]) => mocks.appendComposerDraftText(...args),
  getComposerDraftSnapshot: () => ({ text: mocks.existingComposerDraftText, attachments: [] }),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: (environmentId: string | null) =>
    environmentId === null ? null : { settings: {} },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateWechat: { kind: "mutateWechat", permissionAtom: () => "mock" },
    ensureBot: { kind: "ensureBot", permissionAtom: () => "mock" },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (targets: readonly SettingsTarget[]) =>
    mocks.writableEnvironmentIds ?? new Set(targets.map((entry) => entry.environmentId)),
  readEnvironmentScope: (environmentId: EnvironmentId) =>
    mocks.writableEnvironmentIds === null || mocks.writableEnvironmentIds.has(environmentId),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) => {
    if (resource?.kind === "saveMobilePreferences") return mocks.savePreferences;
    if (resource?.kind === "ensureBot") return mocks.ensureBot;
    return vi.fn();
  },
}));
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
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: ReactNode;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (value: boolean) => void;
  }) => (
    <button
      data-row="switch"
      data-value={String(value)}
      data-disabled={String(disabled)}
      onClick={() => onValueChange?.(!value)}
    >
      {label}
    </button>
  ),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- adding ../../state/botPets and ../../state/use-composer-drafts puts this legacy mocked harness two calls over its maxOccurrences cap.
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    availableTargets: mocks.availableTargets,
    selectedTargets: mocks.selectedTargets,
    toggleEnvironment: mocks.toggleEnvironment,
    selectAll: mocks.selectAll,
  }),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- adding ../../state/botPets and ../../state/use-composer-drafts puts this legacy mocked harness two calls over its maxOccurrences cap.
vi.mock("./useSettingsWriter", () => ({ useSettingsWriter: () => mocks.writeSettings }));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- WechatSettingsSection pulls react-native-svg and is tested directly in WechatSettingsSection.test.tsx.
vi.mock("./WechatSettingsSection", () => ({ WechatSettingsSection: () => null }));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- BotMemorySheet has its own coverage and pulls tag/project stores not mounted in this harness.
vi.mock("../bot/BotMemorySheet", () => ({
  BotMemorySheet: ({
    environmentId,
    botCustomInstructions,
  }: {
    readonly environmentId: EnvironmentId;
    readonly botCustomInstructions: string;
  }) => (
    <div
      data-sheet-title="Memory & instructions"
      data-memory-sheet-env={environmentId}
      data-memory-sheet-instructions={botCustomInstructions}
    />
  ),
}));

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
  mocks.devicePetStyleOverride = null;
  mocks.devicePetStyleOverridesByEnv = {};
  mocks.supportsBotPets = true;
  mocks.writableEnvironmentIds = null;
  mocks.activeEnvPetIds = new Set();
  mocks.customPets = [];
  mocks.sourceEnvIdByPetId = new Map();
  mocks.customPetSyncCounts = new Map();
  mocks.ensureBot.mockClear();
  mocks.upsertCustomPet.mockClear();
  mocks.fetchCustomPetPack.mockReset();
  mocks.fetchCustomPetPack.mockResolvedValue(null);
  mocks.removeCustomPet.mockClear();
  mocks.reconcileCustomPets.mockClear();
  mocks.dispatch.mockClear();
  mocks.existingComposerDraftText = "";
  mocks.appendComposerDraftText.mockClear();
  mocks.savePreferences.mockClear();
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
const iconButton = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const nameInput = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Assistant name"]');
const instructionsInput = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Custom instructions"]');
const expandAdvanced = () =>
  act(() => {
    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
      candidate.textContent?.includes("Advanced"),
    );
    expect(button).toBeDefined();
    button!.click();
  });
const listRowButton = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[data-row="list"]')].find((button) =>
    button.textContent?.trim().startsWith(label),
  );
const sheetTitles = () =>
  [...container.querySelectorAll<HTMLElement>("[data-sheet-title]")].map(
    (element) => element.dataset.sheetTitle,
  );
const switchRow = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[data-row="switch"]')].find(
    (button) => button.textContent?.trim() === label,
  );
const writes = () => mocks.writeSettings.mock.calls.map((call) => call[1]);
const typeInto = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    // React tracks the last value it saw, so go through the native setter before dispatching.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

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

  it("picks the first Bot-enabled environment over the first connected one", () => {
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineC, machineB],
        filterSelectedTargets: [],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("b"));
  });

  it("keeps the environment the multi-select filter showed instead of the first connected one", () => {
    expect(
      resolveBotSettingsTarget({
        availableTargets: [machineA, machineB, machineC],
        filterSelectedTargets: [machineB, machineC],
        selectedEnvironmentId: undefined,
        routeEnvironmentId: undefined,
      })?.environmentId,
    ).toBe(id("b"));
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
    expect(container.textContent).toContain("Supervision model");
    expect(container.textContent).toContain("Same as Alpha");
    expect(container.textContent).not.toContain("Last hour");
    expandAdvanced();
    expect(container.textContent).toContain("Last hour");
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('[data-row="choice"]')].map((row) => ({
        label: row.textContent?.trim(),
        selected: row.dataset.selected,
      })),
    ).toEqual([
      { label: "Above composer", selected: "true" },
      { label: "Top bar capsule", selected: "false" },
      { label: "Corner pet", selected: "false" },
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

  it("closes Machine A's open sheets when it disconnects and keeps them closed on reconnect", () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    expandAdvanced();
    act(() => listRowButton("Model")!.click());
    act(() => listRowButton("History window")!.click());
    expect(sheetTitles()).toEqual(["Model", "Subagent & background history"]);

    // Machine A disconnects: the page falls back to B, so the still-open sheets must not stay
    // mounted and silently retarget the next write onto B.
    mocks.availableTargets = [machineB];
    mocks.selectedTargets = [machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Beta");
    expect(sheetTitles()).toEqual([]);

    // Machine A reconnects: a sheet the user saw close does not pop back open.
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Alpha");
    expect(sheetTitles()).toEqual([]);
  });

  it("shows an empty state when no environment is connected", () => {
    renderScreen();

    expect(container.textContent).toContain("Connect an environment first.");
    expect(menuButtons()).toEqual([]);
  });

  it("replaces the legacy 9-icon grid with Hakimi, Dewey, and Pixel cat pet styles", () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    expect(iconButton("Hakimi")).not.toBeNull();
    expect(iconButton("Dewey")).not.toBeNull();
    expect(iconButton("Pixel cat")).not.toBeNull();
    for (const legacyLabel of ["Dog", "Fish", "Rabbit", "Turtle", "Robot", "Cat paw"]) {
      expect(iconButton(legacyLabel)).toBeNull();
    }
  });

  it("writes each change only to the environment on screen", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    renderScreen("a");

    await act(async () => iconButton("Pixel cat")!.click());
    expect(writes()).toEqual([[{ environmentId: id("a"), patch: { botPetStyle: "pixel_cat" } }]]);

    await act(async () => buttonByLabel("Machine B")!.click());
    await act(async () => iconButton("Dewey")!.click());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual([{ environmentId: id("b"), patch: { botPetStyle: "dewey" } }]);
  });

  it("persists local device pet style override without writing server settings", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    await act(async () => iconButton("This device: Pixel cat")!.click());
    expect(mocks.savePreferences).toHaveBeenCalledWith({ botPetStyleOverride: "pixel_cat" });
    expect(writes()).toEqual([]);

    mocks.devicePetStyleOverride = "pixel_cat";
    renderScreen("a");
    await act(async () => iconButton("Follow environment")!.click());
    expect(mocks.savePreferences).toHaveBeenLastCalledWith({ botPetStyleOverride: null });
    expect(writes()).toEqual([]);
  });

  it("syncs all three entry placements and normalizes legacy placement values", async () => {
    const legacyTarget = target("legacy", "Legacy Machine", {
      botEnabled: true,
      botName: "Legacy",
      botEntryPlacement: "composer_top",
    });
    mocks.availableTargets = [legacyTarget];
    mocks.selectedTargets = [legacyTarget];
    renderScreen("legacy");

    const choiceRows = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[data-row="choice"]')].slice(0, 3);
    expect(
      choiceRows().map((row) => ({
        label: row.textContent?.trim(),
        selected: row.dataset.selected,
      })),
    ).toEqual([
      { label: "Above composer", selected: "true" },
      { label: "Top bar capsule", selected: "false" },
      { label: "Corner pet", selected: "false" },
    ]);

    await act(async () => buttonByLabel("Top bar capsule")!.click());
    expect(writes()).toEqual([
      [{ environmentId: id("legacy"), patch: { botEntryPlacement: "topbar_capsule" } }],
    ]);

    await act(async () => buttonByLabel("Corner pet")!.click());
    expect(writes()[1]).toEqual([
      { environmentId: id("legacy"), patch: { botEntryPlacement: "corner_pet" } },
    ]);

    // Older servers lacking capabilities.botPets disable server pet style & entry placement writes while keeping device overrides usable.
    mocks.supportsBotPets = false;
    renderScreen("legacy");
    expect(iconButton("Pixel cat")?.disabled).toBe(true);
    expect(buttonByLabel("Top bar capsule")?.disabled).toBe(true);
    await act(async () => iconButton("This device: Pixel cat")!.click());
    expect(mocks.savePreferences).toHaveBeenCalledWith({ botPetStyleOverride: "pixel_cat" });
  });

  it("queues a second change on the same environment without crossing machines", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    let resolveFirst: () => void = () => {};
    mocks.writeSettings.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveFirst = () => resolve(undefined);
        }),
    );
    renderScreen("a");

    const input = nameInput();
    expect(input).not.toBeNull();
    await typeInto(input!, "Renamed");

    await act(async () => iconButton("Pixel cat")!.click());
    expect(writes()).toHaveLength(1);

    // Leaving while Machine A still writes saves the unfinished name edit onto Machine A. It has
    // to queue behind the first write instead of being lost or sent early.
    await act(async () => buttonByLabel("Machine B")!.click());
    expect(writes()).toHaveLength(1);

    // Machine B stays usable while Machine A's write is pending.
    await act(async () => iconButton("Dewey")!.click());
    expect(writes()).toHaveLength(2);
    expect(writes()[1]!.map((write) => write.environmentId)).toEqual([id("b")]);

    await act(async () => resolveFirst());
    expect(writes()).toHaveLength(3);
    expect(writes()[2]).toEqual([{ environmentId: id("a"), patch: { botName: "Renamed" } }]);
  });

  it("shows the semantic stall inspection switch on by default under Advanced", () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    const row = () =>
      [...container.querySelectorAll<HTMLElement>('[data-row="switch"]')].find(
        (candidate) => candidate.textContent?.trim() === "Semantic stall inspection",
      );
    expect(row()).toBeUndefined();
    expandAdvanced();
    expect(row()?.dataset.value).toBe("true");
  });

  it("lets a disabled bot be turned on in place", async () => {
    mocks.availableTargets = [machineC];
    mocks.selectedTargets = [machineC];
    renderScreen("c");

    const toggle = switchRow("Enable Gamma");
    expect(toggle?.dataset.value).toBe("false");
    await act(async () => toggle!.click());
    expect(writes()).toEqual([[{ environmentId: id("c"), patch: { botEnabled: true } }]]);
  });

  it("picks a custom supervision model or falls back to Same as Bot", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    act(() => listRowButton("Supervision model")!.click());
    expect(sheetTitles()).toEqual(["Model"]);
    await act(async () => buttonByLabel("Model One")!.click());
    expect(writes()).toEqual([
      [
        {
          environmentId: id("a"),
          patch: { botLaneModelSelection: { instanceId: "codex", model: "model-one" } },
        },
      ],
    ]);
  });

  it("saves or discards custom instructions explicitly", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    renderScreen("a");

    const input = instructionsInput();
    expect(input).not.toBeNull();
    await typeInto(input!, "Keep answers short");
    expect(buttonByLabel("Discard")).not.toBeUndefined();
    expect(buttonByLabel("Save")).not.toBeUndefined();
    await act(async () => buttonByLabel("Discard")!.click());
    expect(writes()).toEqual([]);
    expect(instructionsInput()?.value).toBe("");

    await typeInto(instructionsInput()!, "Keep answers short");
    await act(async () => buttonByLabel("Save")!.click());
    expect(writes()).toEqual([
      [{ environmentId: id("a"), patch: { botCustomInstructions: "Keep answers short" } }],
    ]);
  });

  it("opens BotMemorySheet from the Memory & instructions section and closes it on disconnect", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    mocks.writableEnvironmentIds = new Set();
    renderScreen("a");

    // Memory stays browsable even when settings:write is absent.
    act(() => listRowButton("Memory")!.click());
    expect(sheetTitles()).toContain("Memory & instructions");
    expect(
      container.querySelector("[data-memory-sheet-env]")?.getAttribute("data-memory-sheet-env"),
    ).toBe("a");

    // Disconnecting Machine A closes the sheet so it does not silently retarget Machine B.
    mocks.availableTargets = [machineB];
    mocks.selectedTargets = [machineB];
    renderScreen("a");
    expect(text("settings-title")).toBe("Beta");
    expect(sheetTitles()).toEqual([]);
  });

  it("keeps the name field editable and rolls an unapplied toggle back to the server value", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    let resolveWrite: () => void = () => {};
    mocks.writeSettings.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveWrite = () => resolve(undefined);
        }),
    );
    renderScreen("a");

    const input = nameInput();
    expect(input?.disabled).toBe(false);

    await act(async () => switchRow("Automatically fix issues before reporting")!.click());

    expect(writes()).toEqual([[{ environmentId: id("a"), patch: { botAutoRemediate: false } }]]);
    // The in-flight write must not flip the name field to read-only (Android would jump the
    // ScrollView to it) and the switch must show its new value immediately.
    expect(nameInput()?.disabled).toBe(false);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("false");

    await act(async () => resolveWrite());
    // The write settled but the server never adopted the value, so the switch rolls back instead
    // of staying stuck on an override that no longer has a pending write.
    expect(nameInput()?.disabled).toBe(false);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");
  });

  it("keeps a rapid true -> false -> true toggle on true while the queued write finishes", async () => {
    mocks.availableTargets = [machineA];
    mocks.selectedTargets = [machineA];
    const resolvers: Array<() => void> = [];
    mocks.writeSettings.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          resolvers.push(() => resolve(undefined));
        }),
    );
    renderScreen("a");

    const toggle = () => switchRow("Automatically fix issues before reporting")!.click();
    await act(async () => toggle());
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("false");
    await act(async () => toggle());
    // The second patch is queued behind the first instead of starting a parallel write.
    expect(writes()).toHaveLength(1);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");

    // Write 1 settles while write 2 starts: the override must not flicker back to false.
    await act(async () => resolvers[0]!());
    expect(writes()).toHaveLength(2);
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");

    await act(async () => resolvers[1]!());
    expect(switchRow("Automatically fix issues before reporting")?.dataset.value).toBe("true");
  });

  it("persists per-environment device pet style overrides and renders synced custom pets", async () => {
    mocks.availableTargets = [machineA, machineB];
    mocks.selectedTargets = [machineA, machineB];
    mocks.supportsBotPets = true;
    mocks.customPets = [
      {
        id: CustomBotPetId.make("mochi"),
        name: "Mochi",
        format: "svg",
        digest: "a".repeat(64) as never,
        states: BOT_PET_PACK_STATES,
        sizeBytes: 1024,
        updatedAt: "2026-04-01T00:00:00.000Z" as never,
        deletedAt: null,
        updatedByEnvironmentId: id("a"),
      },
    ];
    renderScreen("a");

    expect(buttonByLabel("Create from photo")).toBeDefined();
    expect(iconButton("Mochi")).not.toBeNull();
    await act(async () => iconButton("Mochi")!.click());
    expect(writes()).toEqual([
      [{ environmentId: id("a"), patch: { botPetStyle: "custom:mochi" } }],
    ]);

    await act(async () => iconButton("This environment: Mochi")!.click());
    expect(mocks.savePreferences).toHaveBeenCalledWith({
      botPetStyleOverridesByEnv: { a: "custom:mochi" },
    });

    mocks.devicePetStyleOverridesByEnv = { a: "custom:mochi" };
    renderScreen("a");
    await act(async () => iconButton("This environment: Follow device default")!.click());
    expect(mocks.savePreferences).toHaveBeenLastCalledWith({
      botPetStyleOverridesByEnv: {},
    });
  });

  it("displays custom pet sync status and opens creator/editor sheets for photo creation, rename, and Bot Skill stylizing", async () => {
    const mochiId = CustomBotPetId.make("mochi");
    const mochiManifest: BotPetPackManifest = {
      id: mochiId,
      name: "Mochi",
      format: "svg",
      digest: "a".repeat(64) as never,
      states: BOT_PET_PACK_STATES,
      sizeBytes: 1024,
      updatedAt: "2026-04-01T00:00:00.000Z" as never,
      deletedAt: null,
      updatedByEnvironmentId: id("a"),
    };
    mocks.availableTargets = [
      target("a", "Machine A", {
        botEnabled: true,
        botName: "Alpha",
        botThreadId: "thread:bot-a",
      }),
      machineB,
    ];
    mocks.selectedTargets = mocks.availableTargets;
    mocks.supportsBotPets = true;
    mocks.customPets = [mochiManifest];
    mocks.customPetSyncCounts = new Map([[mochiId, { syncedCount: 1, totalCapableCount: 2 }]]);
    mocks.fetchCustomPetPack.mockResolvedValue({
      manifest: mochiManifest,
      frames: { idle: "PHN2Zz48L3N2Zz4=" },
    });

    renderScreen("a");

    expect(container.textContent).toContain("Synced 1/2");
    expect(iconButton("Edit Mochi")).not.toBeNull();
    expect(iconButton("Delete Mochi")).not.toBeNull();

    // Create mode opens sheet and supports Stylize with Bot Skill handoff while preserving existing unsent draft text.
    mocks.existingComposerDraftText = "Keep my unsent task";
    act(() => buttonByLabel("Create from photo")!.click());
    expect(sheetTitles()).toContain("Create custom pet");
    act(() => buttonByLabel("Stylize with Bot Skill")!.click());
    expect(mocks.appendComposerDraftText).toHaveBeenCalledWith(
      "a:thread:bot-a",
      expect.stringMatching(/^\n\n\/t3-bot-pet-creator/),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      name: "Bot",
      params: { environmentId: id("a") },
    });

    // Edit mode fetches existing frames, shows all 5 visual states, and saves rename via upsert + reconcile.
    await act(async () => iconButton("Edit Mochi")!.click());
    expect(sheetTitles()).toContain("Edit custom pet");
    expect(mocks.fetchCustomPetPack).toHaveBeenCalledWith({
      environmentId: id("a"),
      id: mochiId,
      digest: "a".repeat(64),
    });
    for (const label of ["Idle", "Working", "Attention", "Stuck", "Celebrate"]) {
      expect(container.textContent).toContain(label);
    }
    const petNameInput = container.querySelector<HTMLInputElement>('input[aria-label="Pet name"]');
    expect(petNameInput?.value).toBe("Mochi");
    await typeInto(petNameInput!, "Mochi Deluxe");
    await act(async () => buttonByLabel("Save changes")!.click());

    expect(mocks.upsertCustomPet).toHaveBeenCalledWith({
      environmentId: id("a"),
      input: {
        id: mochiId,
        name: "Mochi Deluxe",
        format: "svg",
        frames: { idle: "PHN2Zz48L3N2Zz4=" },
        expectedUpdatedAt: "2026-04-01T00:00:00.000Z",
        expectedDigest: "a".repeat(64),
      },
    });
    expect(mocks.reconcileCustomPets).toHaveBeenCalledWith({});
  });

  it("hides Create from photo without settings:write, routes unsynced deletion to owning sibling, strips all stale overrides, and ensures Bot for Bot Skill stylizing", async () => {
    const mochiId = CustomBotPetId.make("mochi");
    const mochiManifest: BotPetPackManifest = {
      id: mochiId,
      name: "Mochi",
      format: "svg",
      digest: "b".repeat(64) as never,
      states: BOT_PET_PACK_STATES,
      sizeBytes: 1024,
      updatedAt: "2026-04-01T00:00:00.000Z" as never,
      deletedAt: null,
      updatedByEnvironmentId: id("b"),
    };
    mocks.availableTargets = [
      target("a", "Machine A", { botEnabled: true, botName: "Alpha", botThreadId: null }),
      machineB,
    ];
    mocks.selectedTargets = mocks.availableTargets;
    mocks.supportsBotPets = true;
    mocks.customPets = [mochiManifest];
    mocks.sourceEnvIdByPetId = new Map([[mochiId, id("b")]]);
    // Machine A lacks write permission -> Create from photo must be hidden.
    mocks.writableEnvironmentIds = new Set([id("b")]);
    renderScreen("a");
    expect(buttonByLabel("Create from photo")).toBeUndefined();

    // Grant write on both machines; Machine A does not own mochi yet (activeEnvPetIds is empty).
    mocks.writableEnvironmentIds = new Set([id("a"), id("b")]);
    mocks.devicePetStyleOverride = "custom:mochi";
    mocks.devicePetStyleOverridesByEnv = {
      a: "custom:mochi",
      b: "custom:mochi",
      c: "pixel_cat",
    };
    renderScreen("a");
    expect(buttonByLabel("Create from photo")).toBeDefined();

    await act(async () => iconButton("Delete Mochi")!.click());
    expect(mocks.removeCustomPet).toHaveBeenCalledWith({
      environmentId: id("b"),
      input: { id: mochiId },
    });
    expect(mocks.savePreferences).toHaveBeenCalledTimes(1);
    expect(mocks.savePreferences).toHaveBeenCalledWith({
      botPetStyleOverride: null,
      botPetStyleOverridesByEnv: { c: "pixel_cat" },
    });

    // Stylize with Bot Skill when botThreadId is null calls ensureBot before appending draft and pushing Bot.
    act(() => buttonByLabel("Create from photo")!.click());
    await act(async () => buttonByLabel("Stylize with Bot Skill")!.click());
    expect(mocks.ensureBot).toHaveBeenCalledWith({ environmentId: id("a"), input: {} });
    expect(mocks.appendComposerDraftText).toHaveBeenCalledWith(
      "a:thread:ensured-bot",
      expect.stringContaining("/t3-bot-pet-creator"),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      name: "Bot",
      params: { environmentId: id("a") },
    });
  });
});
