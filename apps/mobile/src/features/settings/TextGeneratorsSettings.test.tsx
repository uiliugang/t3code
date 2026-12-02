import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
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
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: ({
    value,
    onValueChange,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => <button onClick={() => onValueChange(!value)}>Toggle</button>,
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
    message.replace(/\{(\w+)\}/gu, (match, key: string) => values?.[key] ?? match),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: { permissionAtom: () => null },
    listTextGeneratorModels: { permissionAtom: () => null },
    validateProviderEndpoint: { permissionAtom: () => null },
  },
}));
vi.mock("../../state/query", () => ({ formatEnvironmentQueryError: () => "Failed" }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mutate }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children, trailing }: { children?: ReactNode; trailing?: ReactNode }) => (
    <>
      {trailing}
      {children}
    </>
  ),
}));
vi.mock("./components/SettingsAddButton", () => ({
  SettingsAddButton: ({ onPress }: { onPress: () => void }) => (
    <button onClick={onPress}>Add generator</button>
  ),
}));

import { TextGeneratorsSettings } from "./TextGeneratorsSettings";

it("preserves the stored credential while editing, confirms discard and deletion, and retains failed drafts", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const config = {
    kind: "openaiCompatible" as const,
    label: "Work",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "[REDACTED]",
    enabled: true,
  };
  const settings = { ...DEFAULT_SERVER_SETTINGS, textGenerators: { work: config } };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
        .click(),
    );
  mutate.mockReset();
  confirm.mockReset();
  mutate.mockResolvedValue({ _tag: "Success", value: {} });
  try {
    act(() =>
      root.render(
        <TextGeneratorsSettings
          environment={environment}
          settings={settings}
          providers={[]}
          canManage
        />,
      ),
    );
    press("Work");
    press("Toggle");
    press("Request sheet close");
    expect(confirm).toHaveBeenCalled();
    expect(container.querySelector('input[aria-label="API Key"]')).not.toBeNull();
    await act(async () => {
      press("Save");
    });
    expect(mutate.mock.calls[0]![0].input.patch.textGenerators.work).toMatchObject({
      apiKey: "[REDACTED]",
      enabled: false,
    });
    press("Work");
    press("Remove");
    expect(mutate).toHaveBeenCalledTimes(1);
    mutate.mockResolvedValueOnce({ _tag: "Failure", cause: "failed" });
    await act(async () => {
      confirm.mock.lastCall![0].onConfirm();
    });
    expect(container.querySelector('input[aria-label="API Key"]')).not.toBeNull();
    press("Remove");
    await act(async () => {
      confirm.mock.lastCall![0].onConfirm();
    });
    expect(mutate.mock.lastCall![0].input.patch.textGenerators.work).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it("creates only on save and hides editing when management is forbidden", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const settings = DEFAULT_SERVER_SETTINGS;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
  mutate.mockReset();
  mutate.mockResolvedValue({ _tag: "Success", value: {} });
  try {
    act(() =>
      root.render(
        <TextGeneratorsSettings
          environment={environment}
          settings={settings}
          providers={[]}
          canManage={false}
        />,
      ),
    );
    expect(button("Add generator")).toBeUndefined();
    act(() =>
      root.render(
        <TextGeneratorsSettings
          environment={environment}
          settings={settings}
          providers={[]}
          canManage
        />,
      ),
    );
    act(() => button("Add generator").click());
    expect(mutate).not.toHaveBeenCalled();
    await act(async () => {
      button("Save").click();
    });
    expect(mutate.mock.calls[0]![0].input.patch.textGenerators.openai).toMatchObject({
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
    });
  } finally {
    act(() => root.unmount());
  }
});
