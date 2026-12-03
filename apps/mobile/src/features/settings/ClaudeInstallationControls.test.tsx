import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { CLAUDE_DRIVER, DEFAULT_CLAUDE_INSTANCE_ID } from "./claude-accounts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { SettingsTarget } from "./settings-environment-filter";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";

const { mutate, Children, permission } = vi.hoisted(() => ({
  mutate: vi.fn(),
  permission: { allowed: true },
  Children: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("react-native", () => ({
  View: Children,
  ActivityIndicator: () => null,
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (value: string) => void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      readOnly
    />
  ),
  Switch: () => null,
  useWindowDimensions: () => ({ width: 390 }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => permission.allowed }));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    children,
    primaryAction,
    middleAction,
    secondaryAction,
  }: {
    children: () => ReactNode;
    primaryAction: { accessibilityLabel: string; onPress: () => void };
    middleAction?: { accessibilityLabel: string; onPress: () => void };
    secondaryAction: { accessibilityLabel: string; onPress: () => void };
  }) => (
    <>
      {children()}
      {[primaryAction, middleAction, secondaryAction]
        .filter((a) => a != null)
        .map((a) => (
          <button
            key={a.accessibilityLabel}
            aria-label={a.accessibilityLabel}
            onClick={a.onPress}
          />
        ))}
    </>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/KeyboardSheetBody", () => ({ KeyboardSheetBody: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    children,
    onClose,
    dismissDisabled,
    onRequestClose,
  }: {
    children: ReactNode;
    onClose: () => void;
    onRequestClose?: (close: () => void) => void;
    dismissDisabled?: boolean;
  }) => (
    <section role="dialog">
      <button
        aria-label="Close"
        disabled={dismissDisabled}
        onClick={() => (onRequestClose ? onRequestClose(onClose) : onClose())}
      />
      {children}
    </section>
  ),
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
  ListRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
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
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={label}
      aria-checked={value}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    />
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children: ReactNode;
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </>
  ),
}));
vi.mock("../../lib/useUiTranslation", () => ({ useUiTranslation: () => (text: string) => text }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    mutateProviderInstance: { permissionAtom: () => null },
    refreshProviders: { permissionAtom: () => null },
    startProviderInstall: { permissionAtom: () => null },
    cancelProviderInstall: { permissionAtom: () => null },
    removeProviderInstallation: { permissionAtom: () => null },
    providerInstallState: () => null,
    validateProviderEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/use-atom-command", async () => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    useAtomCommand: (command: unknown) =>
      command === serverEnvironment.refreshProviders ? vi.fn() : mutate,
  };
});

import * as Dialog from "../../components/ui/Dialog";
import {
  ProviderDraftGuard,
  useProviderDraftGuard,
  useRegisterProviderDraft,
} from "./ProviderDraftGuard";
import { ProviderSwipeRow } from "./ProviderSwipeRow";
import { ClaudeAccount } from "./ClaudeAccounts";
import { ClaudeInstallationControls } from "./ClaudeInstallationControls";
import { AddProviderConnection } from "./AddProviderConnection";
import { ClaudeByokProviderSettings } from "./ClaudeByokProviderSettings";

it("keeps API edits until they are reverted before switching the Claude connection", () => {
  mutate.mockReset().mockResolvedValue({ _tag: "Success" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const instanceId = ProviderInstanceId.make("claude_test");
  const instance: ProviderInstanceConfig = {
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Test connection",
    config: { customModelsOnly: true, customModels: ["model"] },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: "https://saved.test", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
    ],
  };
  const provider = { instanceId, driver: instance.driver } as ServerProvider;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (name: string) =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === name)!
      .click();
  try {
    act(() =>
      root.render(
        <ClaudeByokProviderSettings
          environment={environment}
          providers={[provider]}
          allowCreate={false}
        />,
      ),
    );
    act(() => click("Test connection"));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="API base URL"]')!;
    act(() => {
      input.value = "https://draft.test";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Claude account / existing CLI"));
    expect(mutate).not.toHaveBeenCalled();
    expect(input.value).toBe("https://draft.test");
    act(() => click("Revert"));
    expect(input.value).toBe("https://saved.test");
    act(() => click("Claude account / existing CLI"));
    expect(mutate.mock.calls[0]?.[0].input.providerInstanceMutation).toEqual({
      operation: "switch-connection",
      instanceId,
      connectionMode: "existing",
      expectedConnectionMode: "byok",
    });
  } finally {
    act(() => root.unmount());
  }
});

it.each(
  providerClients.definitions.filter((definition) => definition.hasDefaultInstance !== false),
)(
  "adds $driverKind without replacing its implicit default",
  async ({ driverKind: driver, label }) => {
    mutate.mockReset().mockResolvedValue({ _tag: "Success" });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const environment = {
        environmentId: EnvironmentId.make("local"),
        serverConfig: {
          environment: { capabilities: { providerConnectionProfiles: true } },
          settings: DEFAULT_SERVER_SETTINGS,
        },
      } as SettingsTarget;
      act(() => root.render(<AddProviderConnection environment={environment} providers={[]} />));
      act(() => container.querySelector("button")!.click());
      const selectDriver = () =>
        [...container.querySelectorAll("button")]
          .find(
            (button) => button.textContent === (driver === "claudeAgent" ? "Claude Code" : label),
          )!
          .click();
      act(selectDriver);
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
      expect(mutate).not.toHaveBeenCalled();
      act(() => container.querySelector("button")!.click());
      expect(container.querySelector("input")).toBeNull();
      act(selectDriver);
      if (driver === "claudeAgent") {
        act(() =>
          [...container.querySelectorAll("button")]
            .find((button) => button.textContent === "Account")!
            .click(),
        );
      }
      await act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Add")!
          .click(),
      );
      expect(mutate.mock.calls[0]?.[0].input.providerInstanceMutation.instanceId).toBe(
        `${driver}_2`,
      );
      expect(mutate.mock.calls[0]?.[0].input.providerInstanceMutation).toMatchObject({
        operation: "create",
        instance: { driver, enabled: true },
      });
    } finally {
      act(() => root.unmount());
    }
  },
);

it("adds another connection without toggling existing providers and allows retry after failure", async () => {
  mutate.mockReset();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const instanceId = ProviderInstanceId.make("cursor_2");
  const instance: ProviderInstanceConfig = {
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    config: { binaryPath: "/work/cursor" },
    environment: [{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true }],
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const provider = {
    instanceId,
    driver: instance.driver,
    displayName: "Work Cursor",
    enabled: true,
  } as ServerProvider;
  let finish!: (result: { _tag: "Success" | "Failure" }) => void;
  mutate.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderProvider = () =>
    root.render(<AddProviderConnection environment={environment} providers={[provider]} />);
  try {
    act(renderProvider);
    act(() => container.querySelector("button")!.click());
    expect(container.querySelector('[role="switch"]')).toBeNull();
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Grok Build")!
        .click(),
    );
    const add = () => container.querySelector<HTMLButtonElement>('[aria-label="Add"]')!;
    act(() => {
      add().click();
      add().click();
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]?.[0].input.providerInstanceMutation).toEqual({
      operation: "create",
      instanceId: "cursor_3",
      instance: { driver: "cursor", displayName: "Grok Build", enabled: true, config: {} },
    });
    expect(add().disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.disabled).toBe(true);
    await act(async () => finish({ _tag: "Failure" }));
    expect(add().disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.disabled).toBe(
      false,
    );
    act(() => add().click());
    expect(mutate).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ _tag: "Success" });
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add provider"]')!.click());
    expect(
      [...container.querySelectorAll("button")].filter(
        (button) => button.textContent === "Grok Build",
      ),
    ).toHaveLength(1);
    expect(environment.serverConfig.settings.providerInstances[instanceId]).toEqual(instance);
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  { name: "implicit default", instance: undefined },
  {
    name: "configured instance",
    instance: {
      driver: CLAUDE_DRIVER,
      enabled: false,
      config: { binaryPath: "/opt/local/claude", homePath: "~/.claude-work" },
    },
  },
] satisfies { name: string; instance: ProviderInstanceConfig | undefined }[])(
  "switches $name to managed installation",
  ({ instance }) => {
    mutate.mockReset();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const environmentId = EnvironmentId.make("local");
    const instanceId = DEFAULT_CLAUDE_INSTANCE_ID;
    const environment = {
      environmentId,
      serverConfig: {
        environment: { capabilities: {} },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: instance ? { [instanceId]: instance } : {},
        },
      },
    } as SettingsTarget;
    const provider: ServerProvider = {
      instanceId,
      driver: CLAUDE_DRIVER,
      enabled: true,
      installed: false,
      version: null,
      checkedAt: "2026-11-10T00:00:00.000Z",
      status: "error",
      auth: { status: "unknown" },
      models: [],
      slashCommands: [],
      skills: [],
    };
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() =>
        root.render(<ClaudeInstallationControls environment={environment} provider={provider} />),
      );
      act(() =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Managed by T3")!
          .click(),
      );
      expect(mutate).toHaveBeenCalledWith({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              ...(instance ?? { driver: CLAUDE_DRIVER }),
              config: { ...instance?.config, setupMode: "managed" },
            },
          },
        },
      });
    } finally {
      act(() => root.unmount());
    }
  },
);

it.each(["claudeAgent", "codex"] as const)(
  "creates a %s API connection only after its complete configuration is saved",
  async (driver) => {
    mutate.mockReset().mockResolvedValue({ _tag: "Success", value: { providerInstances: {} } });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: {
        environment: { capabilities: { providerConnectionProfiles: true, codexByok: true } },
        settings: DEFAULT_SERVER_SETTINGS,
      },
    } as SettingsTarget;
    const container = document.createElement("div");
    const root = createRoot(container);
    const click = (label: string) =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
        .click();
    const input = (label: string, value: string) => {
      const element = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
    };
    try {
      act(() => root.render(<AddProviderConnection environment={environment} providers={[]} />));
      act(() => click("Add provider"));
      act(() => click(driver === "codex" ? "Codex" : "Claude Code"));
      act(() => click("API Key"));
      expect(mutate).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Check connection");
      act(() => input("API base URL", "https://example.com/v1"));
      act(() => input(driver === "codex" ? "API Key" : "Bearer Token", "secret"));
      act(() => click("Add model"));
      act(() => input("Model ID", "model-1"));
      act(() => click("Done"));
      expect(container.textContent).not.toContain("Check connection");
      await act(async () => {
        click("Save");
        click("Save");
      });
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls[0]?.[0].input.providerInstanceMutation).toMatchObject({
        operation: "create",
        instanceId: `${driver}_2`,
        instance: {
          driver,
          config:
            driver === "codex"
              ? { connectionMode: "byok", setupMode: "existing" }
              : { customModelsOnly: true },
        },
      });
    } finally {
      act(() => root.unmount());
    }
  },
);

it("protects a changed new provider name when closing its sheet", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(Dialog.confirm).mockReset();
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  // The provider list renders the shared client registry's label, which upstream can rename.
  const cursorLabel = providerClients.get(ProviderDriverKind.make("cursor"))!.label;
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <AddProviderConnection environment={environment} providers={[]} />
        </ProviderDraftGuard>,
      ),
    );
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add provider"]')!.click());
    act(() =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === cursorLabel)!.click(),
    );
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    expect(Dialog.confirm).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add provider"]')!.click());
    act(() =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === cursorLabel)!.click(),
    );
    const name = container.querySelector<HTMLInputElement>('[aria-label="Display name"]')!;
    act(() => {
      name.value = "Work";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    const confirmation = vi.mocked(Dialog.confirm).mock.calls[0]![0];
    act(() => confirmation.onCancel?.());
    expect(container.querySelector<HTMLInputElement>('[aria-label="Display name"]')?.value).toBe(
      "Work",
    );
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    act(() => vi.mocked(Dialog.confirm).mock.calls[1]![0].onConfirm?.());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it("discards a new API draft once and clears it before reopening", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(Dialog.confirm).mockReset();
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
      .click();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <AddProviderConnection environment={environment} providers={[]} />
        </ProviderDraftGuard>,
      ),
    );
    act(() => click("Add provider"));
    act(() => click("Claude Code"));
    act(() => click("API Key"));
    const secret = container.querySelector<HTMLInputElement>('input[aria-label="Bearer Token"]')!;
    act(() => {
      secret.value = "secret";
      secret.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Cancel"));
    expect(Dialog.confirm).toHaveBeenCalledTimes(1);
    act(() => vi.mocked(Dialog.confirm).mock.calls[0]![0].onConfirm?.());
    expect(Dialog.confirm).toHaveBeenCalledTimes(1);
    act(() => click("API Key"));
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Bearer Token"]')?.value,
    ).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

it("reports a cancelled connection check and rejects repeated checks and cancellations", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let finish!: (value: unknown) => void;
  mutate.mockReset().mockImplementation(({ input }) =>
    input.check === "cancel"
      ? Promise.resolve({
          _tag: "Success",
          value: { authenticated: false, message: "Check cancelled." },
        })
      : new Promise((resolve) => {
          finish = resolve;
        }),
  );
  const instanceId = ProviderInstanceId.make("claude_check");
  const instance = {
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Check API",
    enabled: true,
    config: { customModelsOnly: true, customModels: ["model"] },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: "https://example.com", sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "secret", sensitive: true },
    ],
  } as ProviderInstanceConfig;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: {} },
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  try {
    act(() =>
      root.render(<ClaudeByokProviderSettings environment={environment} allowCreate={false} />),
    );
    act(() => click("Check API"));
    act(() => {
      click("Check connection");
      click("Check connection");
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    act(() => {
      click("Cancel check");
      click("Cancel check");
    });
    expect(mutate).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ _tag: "Success", value: { authenticated: false, message: "unknown" } });
    });
    expect(container.textContent).toContain("Check cancelled.");
    expect(
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Check connection")
        ?.disabled,
    ).toBe(false);
  } finally {
    act(() => root.unmount());
  }
});

it.each([false, true])("isolates the new sheet from another editor (pending=%s)", (pending) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(Dialog.confirm).mockReset();
  const discard = vi.fn();
  function OtherEditor() {
    useRegisterProviderDraft("local", "other", { dirty: true, pending, discard });
    return null;
  }
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
      .click();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <OtherEditor />
          <AddProviderConnection environment={environment} providers={[]} />
        </ProviderDraftGuard>,
      ),
    );
    act(() => click("Add provider"));
    act(() => click("Close"));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(Dialog.confirm).not.toHaveBeenCalled();
    act(() => click("Add provider"));
    act(() => click("Claude Code"));
    act(() => click("API Key"));
    const secret = container.querySelector<HTMLInputElement>('input[aria-label="Bearer Token"]')!;
    act(() => {
      secret.value = "secret";
      secret.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Close"));
    expect(Dialog.confirm).toHaveBeenCalledOnce();
    act(() => vi.mocked(Dialog.confirm).mock.lastCall![0].onConfirm?.());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(discard).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it.each(["Add Claude account", "Add {name}"])("protects a legacy sheet editor: %s", (entry) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(Dialog.confirm).mockReset();
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { environment: { capabilities: {} }, settings: DEFAULT_SERVER_SETTINGS },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
      .click();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <AddProviderConnection environment={environment} providers={[]} />
        </ProviderDraftGuard>,
      ),
    );
    act(() => click("Add provider"));
    act(() => click(entry));
    const field = container.querySelector<HTMLInputElement>(
      entry === "Add Claude account"
        ? 'input[aria-label="Account name"]'
        : 'input[aria-label="Bearer Token"]',
    )!;
    act(() => {
      field.value = "draft";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Close"));
    expect(Dialog.confirm).toHaveBeenCalledOnce();
    act(() => vi.mocked(Dialog.confirm).mock.lastCall![0].onConfirm?.());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it("retains a failed API creation including its name, credential and models", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mutate.mockReset().mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("failed"))));
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
      .click();
  const input = (label: string, value: string) => {
    const el = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    act(() => root.render(<AddProviderConnection environment={environment} providers={[]} />));
    act(() => click("Add provider"));
    act(() => click("Claude Code"));
    act(() => click("API Key"));
    act(() => input("Display name", "Work API"));
    act(() => input("API base URL", "https://example.com"));
    act(() => input("Bearer Token", "secret"));
    act(() => click("Add model"));
    act(() => input("Model ID", "model-1"));
    act(() => click("Done"));
    await act(async () => click("Save"));
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Display name"]')?.value,
    ).toBe("Work API");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Bearer Token"]')?.value,
    ).toBe("secret");
    expect(container.textContent).toContain("model-1");
    expect(container.textContent).toContain("Save failed. Try again.");
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  { allowed: false, locked: false },
  { allowed: true, locked: true },
])("prevents creation without permission or under managed lock", ({ allowed, locked }) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mutate.mockReset();
  permission.allowed = allowed;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerConnectionProfiles: true } },
      managedPolicy: { organization: "Test", lockedSettings: locked ? ["providerInstances"] : [] },
      settings: DEFAULT_SERVER_SETTINGS,
    },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<AddProviderConnection environment={environment} providers={[]} />));
    const add = container.querySelector<HTMLButtonElement>('[aria-label="Add provider"]')!;
    expect(add.disabled).toBe(true);
    act(() => add.click());
    expect(mutate).not.toHaveBeenCalled();
  } finally {
    permission.allowed = true;
    act(() => root.unmount());
  }
});

it.each([
  { providerConnectionProfiles: false, codexByok: false },
  { providerConnectionProfiles: true, codexByok: false },
])("does not expose the new Codex API path without capability", (capabilities) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { environment: { capabilities }, settings: DEFAULT_SERVER_SETTINGS },
  } as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<AddProviderConnection environment={environment} providers={[]} />));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add provider"]')!.click());
    if (capabilities.providerConnectionProfiles)
      act(() =>
        [...container.querySelectorAll("button")].find((b) => b.textContent === "Codex")!.click(),
      );
    expect(container.textContent).not.toContain("API Key");
  } finally {
    act(() => root.unmount());
  }
});

it("guards a real Claude account edit against swipe mutations and pending saves", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(Dialog.confirm).mockReset();
  vi.mocked(Dialog.alert).mockReset();
  mutate.mockReset();
  let finish!: (result: { _tag: "Success" }) => void;
  mutate.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const instanceId = ProviderInstanceId.make("claude_work");
  const instance = {
    driver: CLAUDE_DRIVER,
    displayName: "Work",
    config: { homePath: "~/.claude-work" },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: {
      environment: { capabilities: { providerInstanceDeletion: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } },
    },
  } as SettingsTarget;
  const provider = {
    instanceId,
    driver: CLAUDE_DRIVER,
    displayName: "Work",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  } as ServerProvider;
  function Account() {
    const guard = useProviderDraftGuard()!;
    return (
      <ClaudeAccount
        environment={environment}
        provider={provider}
        renderRow={(content) => (
          <ProviderSwipeRow
            environment={environment}
            provider={provider}
            onError={() => {}}
            onSwipeableWillOpen={() => {}}
            beforeMutation={(action) => guard.run(action, "local", instanceId)}
          >
            {content}
          </ProviderSwipeRow>
        )}
      />
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
      .click();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <Account />
        </ProviderDraftGuard>,
      ),
    );
    act(() => click("Work"));
    act(() => click("Edit"));
    const name = container.querySelector<HTMLInputElement>('input[aria-label="Account name"]')!;
    act(() => {
      name.value = "Draft";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Disable: Work"));
    expect(Dialog.confirm).toHaveBeenCalledOnce();
    expect(Dialog.alert).not.toHaveBeenCalled();
    act(() => vi.mocked(Dialog.confirm).mock.lastCall![0].onCancel?.());
    expect(name.value).toBe("Draft");
    act(() => click("Disable: Work"));
    act(() => vi.mocked(Dialog.confirm).mock.lastCall![0].onConfirm?.());
    expect(name.value).toBe("Work");
    expect(Dialog.alert).toHaveBeenCalledOnce();
    const actions = vi.mocked(Dialog.alert).mock.lastCall![2]!;
    act(() => {
      actions.find((a) => a.text === "Disable")!.onPress?.();
      actions.find((a) => a.text === "Disable")!.onPress?.();
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    await act(async () => finish({ _tag: "Success" }));
    act(() => {
      name.value = "Pending";
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => click("Save"));
    act(() => click("Disable: Work"));
    act(() => click("Remove provider: Work"));
    expect(Dialog.confirm).toHaveBeenCalledTimes(2);
    expect(Dialog.alert).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledTimes(2);
    await act(async () => finish({ _tag: "Success" }));
  } finally {
    act(() => root.unmount());
  }
});
