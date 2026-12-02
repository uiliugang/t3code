import { ProviderDraftGuard, useProviderDraftGuard } from "./ProviderDraftGuard";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import { translateUi } from "@t3tools/shared/uiLocale";

const { mutate, refresh, confirm, permission, locale, Children } = vi.hoisted(() => ({
  mutate: vi.fn(),
  refresh: vi.fn(),
  confirm: vi.fn(),
  permission: { refresh: true },
  locale: { language: "en" as "en" | "zh-CN" },
  Children: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: Children,
  Switch: () => null,
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "refreshPermission" ? permission.refresh : true),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    children,
    onClose,
    onRequestClose,
  }: {
    children: ReactNode;
    onClose: () => void;
    onRequestClose?: (close: () => void) => void;
  }) => (
    <div>
      <button aria-label="Request sheet close" onClick={() => onRequestClose?.(onClose)} />
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ confirm }));
vi.mock("../../components/ui/KeyboardSheetBody", () => ({ KeyboardSheetBody: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("./ClaudeInstallationControls", () => ({ ClaudeInstallationControls: () => null }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: "alert";
  }) => <span role={accessibilityRole}>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label?: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel ?? label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: ({
    label,
    value,
    onValueChange,
  }: {
    label: string;
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button aria-label={label} onClick={() => onValueChange(!value)}>
      {String(value)}
    </button>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          aria-label={`Select ${action.id}`}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string, values?: Record<string, string>) =>
    translateUi(locale.language, message, values),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateProviderInstance: { permissionAtom: () => null },
    refreshProviders: { permissionAtom: () => "refreshPermission" },
    validateProviderEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === serverEnvironment.refreshProviders ? refresh : mutate,
}));

import { ClaudeByokProviderSettings } from "./ClaudeByokProviderSettings";
import { ProviderModelsEditor } from "./ProviderModelsEditor";
import { serverEnvironment } from "../../state/server";

it("translates built-in parameter titles without changing saved or custom labels", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  locale.language = "zh-CN";
  const change = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.getAttribute("aria-label") === label || item.textContent === label,
      );
      expect(button, label).toBeDefined();
      button!.click();
    });
  try {
    act(() =>
      root.render(
        <ProviderModelsEditor
          driver="claudeAgent"
          models={[
            {
              slug: "model",
              name: "Model",
              capabilities: {
                optionDescriptors: [{ id: "thinking", label: "My thinking", type: "boolean" }],
              },
            },
          ]}
          disabled={false}
          onChange={change}
          onEditingChange={() => {}}
        />,
      ),
    );
    press("Model");
    press(translateUi("zh-CN", "Model parameters"));
    press("快速模式");
    expect(container.textContent).toContain("快速模式");
    expect(container.textContent).toContain("My thinking");
    expect(container.querySelector('button[aria-label="移除 快速模式"]')).not.toBeNull();
    press(translateUi("zh-CN", "Done"));
    expect(change.mock.calls[0]![0][0].capabilities.optionDescriptors).toEqual([
      { id: "thinking", label: "My thinking", type: "boolean" },
      { id: "fastMode", label: "Fast Mode", type: "boolean" },
    ]);
  } finally {
    act(() => root.unmount());
    locale.language = "en";
  }
});

it("opens and closes a new BYOK provider before any validation feedback exists", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ClaudeByokProviderSettings environment={environment} />));
    act(() => container.querySelector("button")!.click());

    expect(container.querySelector('button[aria-label="Add model"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const cancel = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    act(() => cancel!.click());

    expect(container.querySelector('button[aria-label="Add model"]')).toBeNull();
    expect(container.querySelector("button")?.textContent).toMatch(/^Add /u);
  } finally {
    act(() => root.unmount());
  }
});

it.each(["codex", "claudeAgent"] as const)(
  "keeps disabled %s API connections reachable for re-enabling",
  (driver) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const instanceId = ProviderInstanceId.make(`${driver}_work`);
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make(driver),
              displayName: "Work API",
              enabled: false,
              config: driver === "codex" ? { connectionMode: "byok" } : { customModelsOnly: true },
            },
          },
        },
      },
    } as SettingsTarget;
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (showDisabled: boolean) =>
      root.render(
        <ClaudeByokProviderSettings
          environment={environment}
          driver={driver}
          providers={[{ instanceId, enabled: true } as ServerProvider]}
          allowCreate={false}
          showDisabled={showDisabled}
          renderInstance={(provider, content) => (
            <section aria-label={provider.enabled ? "Enabled" : "Disabled"}>{content}</section>
          )}
        />,
      );
    try {
      act(() => render(false));
      expect(container.textContent).not.toContain("Work API");
      act(() => render(true));
      expect(container.querySelector('[aria-label="Disabled"]')?.textContent).toContain("Work API");
      act(() => render(false));
      expect(container.textContent).not.toContain("Work API");
    } finally {
      act(() => root.unmount());
    }
  },
);

it.each(["codex", "claudeAgent"] as const)(
  "edits %s models individually without losing metadata and can revert removals",
  async (driver) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mutate.mockReset();
    const instanceId = ProviderInstanceId.make("test_api");
    const capabilities = {
      optionDescriptors: [
        { id: "reasoning", label: "Reasoning", type: "boolean", currentValue: true },
      ],
    };
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make(driver),
      displayName: "Test API",
      environment:
        driver === "codex"
          ? [
              { name: "T3_CODEX_BASE_URL", value: "http://localhost:9999/v1", sensitive: false },
              { name: "T3_CODEX_API_KEY", value: "test-key", sensitive: true },
            ]
          : [
              { name: "ANTHROPIC_BASE_URL", value: "http://localhost:9999", sensitive: false },
              { name: "ANTHROPIC_AUTH_TOKEN", value: "test-key", sensitive: true },
            ],
      config: {
        ...(driver === "codex" ? { connectionMode: "byok" } : { customModelsOnly: true }),
        customModels: [{ slug: "original", name: "Friendly name", capabilities }, "second"],
      },
    };
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: {
        settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
      },
    } as SettingsTarget;
    mutate.mockImplementation(async ({ input }) => ({
      _tag: "Success",
      value: { providerInstances: { [instanceId]: input.providerInstanceMutation.instance } },
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    const button = (label: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (item) => item.getAttribute("aria-label") === label || item.textContent === label,
      );
      expect(found, label).toBeDefined();
      return found!;
    };
    const press = (label: string) => act(() => button(label).click());
    const fill = (label: string, value: string) =>
      act(() => {
        const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    confirm.mockClear();
    try {
      act(() =>
        root.render(
          <ClaudeByokProviderSettings
            environment={environment}
            driver={driver}
            allowCreate={false}
          />,
        ),
      );
      press("Test API");
      if (driver === "claudeAgent") {
        press("Select bearer");
        expect(
          container.querySelector<HTMLInputElement>('input[aria-label="Bearer Token"]')?.value,
        ).toBe("test-key");
        expect(button("Revert").disabled).toBe(true);
      }
      press("Friendly name");
      fill("Model ID", "second");
      press("Request sheet close");
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Model ID"]')?.value).toBe(
        "second",
      );
      expect(button("Done").disabled).toBe(true);
      expect(container.textContent).toContain("This model ID is already in use.");
      expect(button("Save").disabled).toBe(true);
      fill("Model ID", "first,second");
      expect(button("Done").disabled).toBe(true);
      fill("Model ID", " renamed ");
      fill("Display name (optional)", "Renamed label");
      press("Done");
      press("Remove second");
      press("Revert");
      expect(button("Friendly name")).toBeDefined();
      expect(button("second")).toBeDefined();
      press("Friendly name");
      fill("Model ID", "renamed");
      fill("Display name (optional)", "Renamed label");
      press("Done");
      press("Add model");
      expect(button("Done").disabled).toBe(true);
      fill("Model ID", "third");
      press("Cancel");
      act(() => confirm.mock.lastCall?.[0].onConfirm());
      expect(container.textContent).not.toContain("third");
      press("Remove second");
      await act(async () => button("Save").click());
      expect(
        mutate.mock.calls[0]?.[0].input.providerInstanceMutation.instance.config.customModels,
      ).toEqual([{ slug: "renamed", name: "Renamed label", capabilities }]);
      const saved = mutate.mock.calls[0]![0].input.providerInstanceMutation.instance;
      act(() =>
        root.render(
          <ClaudeByokProviderSettings
            environment={{
              ...environment,
              serverConfig: {
                ...environment.serverConfig,
                settings: {
                  ...environment.serverConfig.settings,
                  providerInstances: {
                    [instanceId]: {
                      ...saved,
                      environment: saved.environment.map(
                        (variable: { name: string; sensitive: boolean; value: string }) =>
                          variable.sensitive
                            ? { ...variable, value: "", valueRedacted: true }
                            : variable,
                      ),
                    },
                  },
                },
              },
            }}
            driver={driver}
            allowCreate={false}
          />,
        ),
      );
      expect(container.querySelector('input[aria-label="Display name"]')).not.toBeNull();
      expect(button("Renamed label")).toBeDefined();
    } finally {
      act(() => root.unmount());
    }
  },
);

it.each(["codex", "claudeAgent"] as const)(
  "preserves %s drafts across refresh and synchronizes clean and saved values",
  async (driver) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mutate.mockReset();
    const instanceId = ProviderInstanceId.make("refresh_api");
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make(driver),
      displayName: "API",
      config: {
        ...(driver === "codex" ? { connectionMode: "byok" } : { customModelsOnly: true }),
        customModels: ["model"],
      },
      environment:
        driver === "codex"
          ? [
              { name: "T3_CODEX_BASE_URL", value: "https://old.example", sensitive: false },
              { name: "T3_CODEX_API_KEY", value: "key", sensitive: true },
            ]
          : [
              { name: "ANTHROPIC_BASE_URL", value: "https://old.example", sensitive: false },
              { name: "ANTHROPIC_AUTH_TOKEN", value: "key", sensitive: true },
            ],
    };
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: {
        settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
      },
    } as SettingsTarget;
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (value: ProviderInstanceConfig) =>
      root.render(
        <ClaudeByokProviderSettings
          environment={{
            ...environment,
            serverConfig: {
              ...environment.serverConfig,
              settings: {
                ...environment.serverConfig.settings,
                providerInstances: { [instanceId]: value },
              },
            },
          }}
          driver={driver}
          allowCreate={false}
        />,
      );
    const press = (label: string) =>
      act(() =>
        [...container.querySelectorAll("button")]
          .find(
            (button) => button.getAttribute("aria-label") === label || button.textContent === label,
          )!
          .click(),
      );
    const fill = (label: string, value: string) =>
      act(() => {
        const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const value = (label: string) =>
      container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.value;
    try {
      act(() => render(instance));
      press("API");
      const refreshed = { ...instance, displayName: "Updated" };
      act(() => render(refreshed));
      expect(value("Display name")).toBe("Updated");
      press("model");
      const duringEdit = {
        ...refreshed,
        displayName: "During edit",
        environment: refreshed.environment!.map((entry) =>
          entry.sensitive ? entry : { ...entry, value: "https://edit.example" },
        ),
      };
      act(() => render(duringEdit));
      press("Request sheet close");
      expect(value("Display name")).toBe("During edit");
      expect(value("API base URL")).toBe("https://edit.example");
      let finishCheck!: (result: unknown) => void;
      mutate.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishCheck = resolve;
          }),
      );
      press("Check connection");
      const duringCheck = { ...duringEdit, displayName: "During check" };
      act(() => render(duringCheck));
      await act(async () => finishCheck({ _tag: "Success", value: { message: "OK" } }));
      expect(value("Display name")).toBe("During check");
      fill("Display name", "Draft");
      const latest = {
        ...refreshed,
        displayName: "Latest",
        environment: refreshed.environment!.map((entry) =>
          entry.sensitive ? entry : { ...entry, value: "https://new.example" },
        ),
      };
      act(() => render(latest));
      expect(value("Display name")).toBe("Draft");
      expect(value("API base URL")).toBe("https://edit.example");
      press("Revert");
      expect(value("Display name")).toBe("Latest");
      expect(value("API base URL")).toBe("https://new.example");
      press("model");
      fill("Model ID", "editing");
      act(() => render({ ...latest, displayName: "External" }));
      expect(value("Model ID")).toBe("editing");
      press("Revert");
      expect(value("Model ID")).toBeUndefined();
      expect(value("Display name")).toBe("External");
      fill("Display name", "Saved");
      let finishSave!: () => void;
      mutate.mockImplementation(
        ({ input }) =>
          new Promise((resolve) => {
            finishSave = () =>
              resolve({
                _tag: "Success",
                value: {
                  providerInstances: { [instanceId]: input.providerInstanceMutation.instance },
                },
              });
          }),
      );
      press("Save");
      act(() => render({ ...latest, displayName: "While saving" }));
      await act(async () => finishSave());
      expect(value("Display name")).toBe("Saved");
      act(() => render({ ...latest, displayName: "While saving" }));
      expect(value("Display name")).toBe("Saved");
      act(() => render({ ...latest, displayName: "New event" }));
      expect(value("Display name")).toBe("New event");
    } finally {
      act(() => root.unmount());
    }
  },
);

it("registers a real BYOK editor draft with its page guard", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const id = ProviderInstanceId.make("guarded");
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Guarded",
            config: { connectionMode: "byok", customModels: ["one"] },
          },
        },
      },
    },
  } as SettingsTarget;
  let guard: ReturnType<typeof useProviderDraftGuard>;
  function Reader() {
    guard = useProviderDraftGuard();
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const action = vi.fn();
  confirm.mockClear();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <Reader />
          <ClaudeByokProviderSettings
            environment={environment}
            driver="codex"
            allowCreate={false}
          />
        </ProviderDraftGuard>,
      ),
    );
    const press = (label: string) =>
      act(() =>
        [...container.querySelectorAll("button")]
          .find(
            (button) => button.getAttribute("aria-label") === label || button.textContent === label,
          )!
          .click(),
      );
    press("Guarded");
    press("one");
    act(() => guard!.run(action));
    expect(confirm).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    act(() => confirm.mock.lastCall![0].onConfirm());
    expect(action).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
  }
});

it("keeps parameter edits in the model draft until Done and confirms discard", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  confirm.mockClear();
  mutate.mockClear();
  const instanceId = ProviderInstanceId.make("test_params");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    displayName: "API",
    config: {
      connectionMode: "byok",
      customModels: [
        {
          slug: "one",
          name: "One",
          capabilities: {
            optionDescriptors: [
              { id: "custom", label: "Custom", type: "boolean", currentValue: true, role: "mode" },
            ],
          },
        },
      ],
    },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const b = [...container.querySelectorAll("button")].find(
        (x) => x.getAttribute("aria-label") === label || x.textContent === label,
      );
      expect(b, label).toBeDefined();
      b!.click();
    });
  try {
    act(() =>
      root.render(
        <ClaudeByokProviderSettings environment={environment} driver="codex" allowCreate={false} />,
      ),
    );
    press("API");
    press("One");
    press("Model parameters");
    press("Default");
    press("Request sheet close");
    expect(confirm).toHaveBeenCalledTimes(1);
    act(() => confirm.mock.lastCall?.[0].onConfirm());
    press("One");
    press("Model parameters");
    expect(container.querySelector('button[aria-label="Default"]')?.textContent).toBe("true");
    press("Reasoning");
    expect(container.querySelectorAll('input[aria-label="Choice value"]')).toHaveLength(4);
    press("Done");
    expect(mutate).not.toHaveBeenCalled();
    press("One");
    press("Model parameters");
    expect(container.querySelectorAll('input[aria-label="Choice value"]')).toHaveLength(4);
  } finally {
    act(() => root.unmount());
  }
});

it("searches the catalog, prevents duplicates and keeps manually entered details", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const change = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const b = [...container.querySelectorAll("button")].find(
        (x) => x.getAttribute("aria-label") === label || x.textContent === label,
      );
      expect(b, label).toBeDefined();
      b!.click();
    });
  const fill = (label: string, value: string) =>
    act(() => {
      const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    act(() =>
      root.render(
        <ProviderModelsEditor
          driver="codex"
          models={[{ slug: "old", name: "Old", capabilities: null }]}
          builtInModels={[
            { slug: "old", name: "Old catalog", isCustom: false, capabilities: null },
            { slug: "new", name: "New catalog", isCustom: false, capabilities: null },
          ]}
          disabled={false}
          onChange={change}
          onEditingChange={() => {}}
        />,
      ),
    );
    press("Add model");
    fill("Display name (optional)", "Manual");
    press("Model parameters");
    press("Reasoning");
    press("Choose from catalog");
    expect(
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Old catalog")
        ?.disabled,
    ).toBe(true);
    fill("Search models", "missing");
    expect(container.textContent).toContain("No models found");
    fill("Search models", "new");
    press("New catalog");
    press("Done");
    expect(change.mock.calls[0]![0][1]).toMatchObject({
      slug: "new",
      name: "Manual",
      capabilities: { optionDescriptors: [{ id: "reasoningEffort" }] },
    });
  } finally {
    act(() => root.unmount());
  }
});

it("syncs Codex once, retries failures and ignores results after closing the model sheet", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  refresh.mockReset();
  const instanceId = ProviderInstanceId.make("sync_api");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    displayName: "API",
    config: { connectionMode: "byok", setupMode: "existing", customModels: ["old"] },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const provider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    models: [],
  } as unknown as ServerProvider;
  let resolve: (result: unknown) => void = () => {};
  refresh.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) => {
    const b = [...container.querySelectorAll("button")].find(
      (x) => x.getAttribute("aria-label") === label || x.textContent === label,
    );
    expect(b, label).toBeDefined();
    return b!;
  };
  const press = (label: string) => act(() => button(label).click());
  try {
    act(() =>
      root.render(
        <ClaudeByokProviderSettings
          environment={environment}
          driver="codex"
          providers={[provider]}
          allowCreate={false}
        />,
      ),
    );
    press("API");
    press("Add model");
    press("Choose from catalog");
    press("Sync models");
    expect(button("Syncing models…").disabled).toBe(true);
    act(() => button("Syncing models…").click());
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ _tag: "Failure" }));
    expect(container.textContent).toContain("Could not sync models");
    press("Sync models");
    expect(refresh).toHaveBeenCalledTimes(2);
    press("Cancel");
    press("Add model");
    press("Choose from catalog");
    await act(async () =>
      resolve({
        _tag: "Success",
        value: {
          providers: [
            {
              ...provider,
              models: [{ slug: "late", name: "Late", isCustom: false, capabilities: null }],
            },
          ],
        },
      }),
    );
    expect(container.textContent).not.toContain("Late");
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  { driver: "codex" as const, setupMode: "managed", enabled: true, installed: true },
  { driver: "codex" as const, setupMode: "existing", enabled: false, installed: true },
  { driver: "codex" as const, setupMode: "existing", enabled: true, installed: false },
  { driver: "claudeAgent" as const, setupMode: "existing", enabled: true, installed: true },
])(
  "does not offer unsupported model synchronization: $driver $setupMode $enabled $installed",
  ({ driver, setupMode, enabled, installed }) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const instanceId = ProviderInstanceId.make("gated_api");
    const instance = {
      driver: ProviderDriverKind.make(driver),
      displayName: "API",
      config:
        driver === "codex"
          ? { connectionMode: "byok", setupMode, customModels: ["old"] }
          : { customModelsOnly: true, customModels: ["old"] },
    };
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: {
        settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
      },
    } as SettingsTarget;
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make(driver),
      enabled,
      installed,
      status: "ready",
      models: [],
    } as unknown as ServerProvider;
    const container = document.createElement("div");
    const root = createRoot(container);
    const press = (label: string) =>
      act(() => {
        const b = [...container.querySelectorAll("button")].find(
          (x) => x.getAttribute("aria-label") === label || x.textContent === label,
        );
        expect(b, label).toBeDefined();
        b!.click();
      });
    try {
      act(() =>
        root.render(
          <ClaudeByokProviderSettings
            environment={environment}
            driver={driver}
            providers={[provider]}
            allowCreate={false}
          />,
        ),
      );
      press("API");
      press("Add model");
      press("Choose from catalog");
      expect(
        [...container.querySelectorAll("button")].some((b) => b.textContent === "Sync models"),
      ).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  },
);

it("normalizes edited choices and saves metadata only after the provider is saved", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mutate.mockReset();
  mutate.mockImplementation(() => new Promise(() => {}));
  confirm.mockReset();
  const instanceId = ProviderInstanceId.make("choices_api");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    displayName: "API",
    environment: [
      { name: "T3_CODEX_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "T3_CODEX_API_KEY", value: "key", sensitive: true },
    ],
    config: {
      connectionMode: "byok",
      customModels: [
        {
          slug: "one",
          name: "One",
          capabilities: {
            optionDescriptors: [
              {
                id: "customChoice",
                label: "Custom",
                description: "Details",
                role: "reasoning",
                type: "select",
                currentValue: "low",
                options: [
                  { id: "low", label: "low", isDefault: true },
                  { id: "high", label: "High label", description: "Keep" },
                ],
              },
            ],
          },
        },
      ],
    },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === label || b.textContent === label,
      );
      expect(button, label).toBeDefined();
      button!.click();
    });
  const fill = (index: number, value: string) =>
    act(() => {
      const input = container.querySelectorAll<HTMLInputElement>(
        'input[aria-label="Choice value"]',
      )[index]!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    act(() =>
      root.render(
        <ClaudeByokProviderSettings environment={environment} driver="codex" allowCreate={false} />,
      ),
    );
    press("API");
    press("One");
    press("Model parameters");
    fill(0, "  ");
    expect(container.textContent).toContain("Enter unique choice values.");
    fill(0, " high ");
    expect(container.textContent).toContain("Enter unique choice values.");
    fill(0, " medium ");
    press("Request sheet close");
    expect(confirm).toHaveBeenCalledTimes(1);
    act(() => confirm.mock.lastCall?.[0].onConfirm());
    press("One");
    press("Model parameters");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Choice value"]')!.value,
    ).toBe("low");
    fill(0, " medium ");
    press("Done");
    expect(mutate).not.toHaveBeenCalled();
    press("One");
    press("Model parameters");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Choice value"]')!.value,
    ).toBe("medium");
    expect(container.querySelectorAll("button[aria-label=Default]")).toHaveLength(1);
    fill(1, " high-new ");
    press("Set default");
    press("Done");
    press("Save");
    const saved =
      mutate.mock.calls[0]![0].input.providerInstanceMutation.instance.config.customModels[0]
        .capabilities.optionDescriptors[0];
    expect(saved).toMatchObject({
      id: "customChoice",
      description: "Details",
      role: "reasoning",
      currentValue: "high-new",
      options: [
        { id: "medium", label: "medium", isDefault: false },
        { id: "high-new", label: "High label", description: "Keep", isDefault: true },
      ],
    });
  } finally {
    act(() => root.unmount());
  }
});

it("filters runtime-only catalog choices for Claude and skips empty selects", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const change = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === label || b.textContent === label,
      );
      expect(button, label).toBeDefined();
      button!.click();
    });
  const select = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    currentValue: "injected",
    promptInjectedValues: ["injected"],
    options: [
      { id: "injected", label: "injected", isDefault: true },
      { id: "normal", label: "Normal", isDefault: true },
    ],
  };
  try {
    act(() =>
      root.render(
        <ProviderModelsEditor
          driver="claudeAgent"
          models={[]}
          builtInModels={[
            {
              slug: "model",
              name: "Catalog",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  select,
                  { ...select, id: "contextWindow" },
                  { ...select, id: "empty", options: [select.options[0]!] },
                ],
              },
            },
          ]}
          disabled={false}
          onChange={change}
          onEditingChange={() => {}}
        />,
      ),
    );
    press("Add model");
    press("Choose from catalog");
    press("Catalog");
    press("Done");
    const descriptors = change.mock.calls[0]![0][0].capabilities.optionDescriptors;
    expect(descriptors).toEqual([
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "normal",
        options: [{ id: "normal", label: "Normal", isDefault: true }],
      },
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  ["claudeAgent", "renamed", true],
  ["codex", "renamed", false],
  ["claudeAgent", "original", false],
] as const)(
  "preserves custom parameters when editing %s model %s",
  (driver, slug, removeContext) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    confirm.mockClear();
    const change = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    const context = {
      id: "contextWindow",
      label: "Context",
      type: "boolean" as const,
      currentValue: true,
    };
    const custom = {
      id: "custom",
      label: "Custom",
      description: "Keep this description",
      type: "boolean" as const,
      currentValue: true,
    };
    const model = {
      slug: "original",
      name: "Original",
      capabilities: { optionDescriptors: [context, custom] },
    };
    const press = (label: string) =>
      act(() => {
        const button = [...container.querySelectorAll("button")].find(
          (item) => item.getAttribute("aria-label") === label || item.textContent === label,
        );
        expect(button, label).toBeDefined();
        button!.click();
      });
    const fill = (label: string, value: string) =>
      act(() => {
        const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    try {
      act(() =>
        root.render(
          <ProviderModelsEditor
            driver={driver}
            models={[model]}
            disabled={false}
            onChange={change}
            onEditingChange={() => {}}
          />,
        ),
      );
      press("Original");
      fill("Model ID", slug);
      fill("Display name (optional)", "Changed name");
      press("Cancel");
      act(() => confirm.mock.lastCall?.[0].onConfirm());
      expect(change).not.toHaveBeenCalled();
      press("Original");
      fill("Model ID", slug);
      fill("Display name (optional)", "Changed name");
      press("Done");
      expect(change).toHaveBeenCalledWith([
        {
          ...model,
          slug,
          name: "Changed name",
          capabilities: {
            ...model.capabilities,
            optionDescriptors: removeContext ? [custom] : [context, custom],
          },
        },
      ]);
    } finally {
      act(() => root.unmount());
    }
  },
);

it("hides catalog synchronization when refresh permission is denied", () => {
  permission.refresh = false;
  refresh.mockReset();
  const instanceId = ProviderInstanceId.make("no_refresh");
  const instance = {
    driver: ProviderDriverKind.make("codex"),
    displayName: "API",
    config: { connectionMode: "byok", setupMode: "existing", customModels: [] },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const provider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    models: [],
  } as unknown as ServerProvider;
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === label || b.textContent === label,
      );
      expect(button, label).toBeDefined();
      button!.click();
    });
  try {
    act(() =>
      root.render(
        <ClaudeByokProviderSettings
          environment={environment}
          driver="codex"
          providers={[provider]}
          allowCreate={false}
        />,
      ),
    );
    press("API");
    press("Add model");
    press("Choose from catalog");
    expect(container.textContent).not.toContain("Sync models");
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    permission.refresh = true;
  }
});
