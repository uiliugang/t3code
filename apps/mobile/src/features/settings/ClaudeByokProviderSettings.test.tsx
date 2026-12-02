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

const { mutate, confirm, Children } = vi.hoisted(() => ({
  mutate: vi.fn(),
  confirm: vi.fn(),
  Children: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("react-native", () => ({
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
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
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
vi.mock("../../components/ui/ListToggleRow", () => ({ ListToggleRow: () => null }));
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
    message.replace(/\{(\w+)\}/gu, (match, key: string) => values?.[key] ?? match),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateProviderInstance: { permissionAtom: () => null },
    validateProviderEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));

import { ClaudeByokProviderSettings } from "./ClaudeByokProviderSettings";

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

    const revert = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Revert",
    );
    act(() => revert!.click());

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
