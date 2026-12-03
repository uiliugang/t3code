import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";

const { mutate, confirm, access, Children } = vi.hoisted(() => ({
  mutate: vi.fn(),
  access: { update: true, discover: true, settings: undefined as unknown },
  confirm: vi.fn(),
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
  useAtomValue: (atom: "update" | "discover" | "settings") => access[atom],
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "test-id" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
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
    settingsValueAtom: () => "settings",
    updateSettings: { permissionAtom: () => "update" },
    listTextGeneratorModels: { permissionAtom: () => "discover" },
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
  SettingsAddButton: ({
    onPress,
    accessibilityLabel,
  }: {
    onPress: () => void;
    accessibilityLabel: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      Add generator
    </button>
  ),
}));

import { TextGeneratorsSettings } from "./TextGeneratorsSettings";
import { VirtualModelSections } from "./VirtualModelSections";
import {
  ProviderDraftGuard,
  useProviderDraftGuard,
  useRegisterProviderDraft,
} from "./ProviderDraftGuard";

it("preserves the stored credential while editing, confirms discard and deletion, and retains failed drafts", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const config = {
    kind: "openaiCompatible" as const,
    label: "Work",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "••••••",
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
      apiKey: "••••••",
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
    expect(mutate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("API key is required");
  } finally {
    act(() => root.unmount());
  }
});

it("invalidates discovery, enforces permissions and preserves failed edits", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  access.discover = true;
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      work: {
        kind: "openaiCompatible" as const,
        label: "Work",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "••••••",
        enabled: true,
      },
    },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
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
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
        .click(),
    );
  const change = (label: string, value: string) =>
    act(() => {
      const input = container.querySelector(`input[aria-label="${label}"]`)! as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  mutate.mockReset();
  confirm.mockReset();
  try {
    render();
    press("Work");
    mutate.mockResolvedValueOnce({ _tag: "Success", value: { models: [] } });
    await act(async () => press("Find models"));
    expect(container.textContent).toContain("No models found");
    expect(mutate.mock.calls[0]![0].input).not.toHaveProperty("test");
    mutate.mockResolvedValueOnce({
      _tag: "Success",
      value: { models: [{ id: "old", name: "Old" }] },
    });
    await act(async () => press("Find models"));
    expect(container.textContent).toContain("Old");
    change("API Key", "new-key");
    expect(container.textContent).not.toContain("Old");
    mutate.mockResolvedValueOnce({ _tag: "Failure", cause: "failed" });
    await act(async () => press("Find models"));
    expect(container.textContent).toContain("Failed");
    change("Model ID", "manual");
    change("Display name", "Draft");
    mutate.mockResolvedValueOnce({ _tag: "Failure", cause: "failed" });
    await act(async () => press("Save"));
    expect(
      (container.querySelector('input[aria-label="Model ID"]') as HTMLInputElement).value,
    ).toBe("manual");
    expect(
      (container.querySelector('input[aria-label="Display name"]') as HTMLInputElement).value,
    ).toBe("Draft");
    expect(mutate.mock.lastCall![0].input.patch.textGenerators.work.apiKey).toBe("new-key");
    const calls = mutate.mock.calls.length;
    access.update = false;
    render();
    press("Select anthropic");
    press("Find models");
    press("Save");
    expect(mutate).toHaveBeenCalledTimes(calls);
  } finally {
    access.update = true;
    access.discover = true;
    act(() => root.unmount());
  }
});

it("respects managed locks and preserves secret references", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  const reference = { provider: "vault", reference: "path/key" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      work: {
        kind: "openaiCompatible" as const,
        label: "Work",
        baseUrl: "https://api.openai.com/v1",
        apiKey: reference,
        enabled: true,
      },
    },
  } as unknown as typeof DEFAULT_SERVER_SETTINGS;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (lockedSettings: string[]) =>
    act(() =>
      root.render(
        <TextGeneratorsSettings
          environment={
            {
              environmentId: EnvironmentId.make("local"),
              serverConfig: { settings, managedPolicy: { lockedSettings } },
            } as unknown as SettingsTarget
          }
          settings={settings}
          providers={[]}
          canManage
        />,
      ),
    );
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === label || b.getAttribute("aria-label") === label,
    )!;
  mutate.mockReset();
  confirm.mockReset();
  mutate.mockResolvedValue({ _tag: "Success", value: {} });
  try {
    render(["textGenerators"]);
    expect(button("Add a text generator")).toBeUndefined();
    expect(button("Work").disabled).toBe(true);
    for (const path of ["textGenerators.work", "textGenerators.work.apiKey"]) {
      render([path]);
      expect(button("Work").disabled).toBe(true);
    }
    render([]);
    act(() => button("Work").click());
    act(() => button("Remove").click());
    expect(mutate).not.toHaveBeenCalled();
    await act(async () => button("Save").click());
    expect(mutate.mock.lastCall![0].input.patch.textGenerators.work.apiKey).toEqual(reference);
  } finally {
    act(() => root.unmount());
  }
});

it("discovers a catalog without the current model while preserving credentials and edits", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  access.discover = true;
  const reference = { provider: "vault", reference: "path/key" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      work: {
        kind: "openaiCompatible" as const,
        label: "Work",
        baseUrl: "https://api.openai.com/v1",
        apiKey: reference,
        model: "current-model",
        enabled: true,
      },
    },
  } as unknown as typeof DEFAULT_SERVER_SETTINGS;
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings },
  } as unknown as SettingsTarget;
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find(
          (button) => button.textContent === label || button.getAttribute("aria-label") === label,
        )!
        .click(),
    );
  const model = () => container.querySelector('input[aria-label="Model ID"]') as HTMLInputElement;
  mutate.mockReset();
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
    mutate.mockResolvedValueOnce({ _tag: "Failure", cause: "failed" });
    await act(async () => press("Find models"));
    expect(mutate.mock.lastCall![0].input).toMatchObject({
      refresh: true,
      config: { apiKey: reference },
    });
    expect(mutate.mock.lastCall![0].input.config).not.toHaveProperty("model");
    expect(mutate.mock.lastCall![0].input).not.toHaveProperty("test");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Failed");
    expect(model().value).toBe("current-model");
    mutate.mockResolvedValueOnce({
      _tag: "Success",
      value: { models: [{ id: "other-model", name: "Other model" }] },
    });
    await act(async () => press("Find models"));
    expect(model().value).toBe("current-model");
    press("Select other-model");
    expect(model().value).toBe("other-model");
    mutate.mockResolvedValueOnce({ _tag: "Success", value: {} });
    await act(async () => press("Save"));
    expect(mutate.mock.lastCall![0].input.patch.textGenerators.work).toMatchObject({
      model: "other-model",
      apiKey: reference,
    });
  } finally {
    act(() => root.unmount());
  }
});

it("ignores discovery that resolves after the editor is replaced", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  access.discover = true;
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      work: {
        kind: "openaiCompatible" as const,
        label: "Work",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "••••••",
        enabled: true,
      },
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (id: string) =>
    act(() =>
      root.render(
        <TextGeneratorsSettings
          key={id}
          environment={
            {
              environmentId: EnvironmentId.make(id),
              serverConfig: { settings },
            } as unknown as SettingsTarget
          }
          settings={settings}
          providers={[]}
          canManage
        />,
      ),
    );
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );
  let resolve!: (value: unknown) => void;
  mutate.mockReset();
  mutate.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  try {
    render("one");
    press("Work");
    press("Find models");
    render("two");
    press("Work");
    await act(async () =>
      resolve({ _tag: "Success", value: { models: [{ id: "stale", name: "Stale model" }] } }),
    );
    expect(container.textContent).not.toContain("Stale model");
  } finally {
    act(() => root.unmount());
  }
});

it("requires keys for hosted presets while allowing an unauthenticated custom endpoint", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  access.discover = true;
  const settings = DEFAULT_SERVER_SETTINGS;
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
  const change = (label: string, value: string) =>
    act(() => {
      const input = container.querySelector(`input[aria-label="${label}"]`)! as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  mutate.mockReset();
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
    press("Add a text generator");
    for (const preset of ["openai", "openrouter", "anthropic"]) {
      press(`Select ${preset}`);
      press("Save");
      expect(container.textContent).toContain("API key is required");
      expect(mutate).not.toHaveBeenCalled();
    }
    press("Select custom");
    press("Save");
    expect(container.textContent).toContain("Invalid configuration");
    change("API base URL", "https://example.com/v1");
    await act(async () => press("Save"));
    expect(mutate.mock.lastCall![0].input.patch.textGenerators.custom.apiKey).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

it("protects generator drafts through VirtualModelSections while keeping other drafts isolated", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  access.update = true;
  access.discover = true;
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    virtualModels: {},
    textGenerators: {
      work: {
        kind: "openaiCompatible" as const,
        label: "Work",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "••••••",
        enabled: true,
      },
    },
  };
  const environment = {
    environmentId: EnvironmentId.make("local"),
    serverConfig: { settings },
  } as unknown as SettingsTarget;
  const otherDiscard = vi.fn();
  const navigate = vi.fn();
  let guard!: NonNullable<ReturnType<typeof useProviderDraftGuard>>;
  function OtherDraft() {
    guard = useProviderDraftGuard()!;
    useRegisterProviderDraft("local", "work", {
      dirty: true,
      pending: false,
      discard: otherDiscard,
    });
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
        .click(),
    );
  const change = (value: string) =>
    act(() => {
      const input = container.querySelector(
        'input[aria-label="Display name"]',
      )! as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  mutate.mockReset();
  confirm.mockReset();
  try {
    act(() =>
      root.render(
        <ProviderDraftGuard>
          <OtherDraft />
          <VirtualModelSections environment={environment} providers={[]} canManage />
        </ProviderDraftGuard>,
      ),
    );
    press("Work");
    change("Draft");
    press("Request sheet close");
    act(() => confirm.mock.lastCall![0].onCancel());
    expect(
      (container.querySelector('input[aria-label="Display name"]') as HTMLInputElement).value,
    ).toBe("Draft");
    press("Cancel");
    act(() => confirm.mock.lastCall![0].onConfirm());
    expect(container.querySelector('input[aria-label="Display name"]')).toBeNull();
    expect(otherDiscard).not.toHaveBeenCalled();
    press("Work");
    change("Again");
    act(() => guard.run(navigate));
    const prompt = confirm.mock.lastCall![0];
    act(() => {
      prompt.onConfirm();
      prompt.onConfirm();
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(otherDiscard).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it.each(["Find models", "Save", "Remove"])(
  "blocks page and sheet actions while %s is pending, then retains failed drafts",
  async (operation) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    access.update = true;
    access.discover = true;
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerators: {
        work: {
          kind: "openaiCompatible" as const,
          label: "Work",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "••••••",
          enabled: true,
        },
      },
    };
    const environment = {
      environmentId: EnvironmentId.make("local"),
      serverConfig: { settings },
    } as unknown as SettingsTarget;
    let guard!: NonNullable<ReturnType<typeof useProviderDraftGuard>>;
    function Capture() {
      guard = useProviderDraftGuard()!;
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const press = (label: string) =>
      act(() =>
        [...container.querySelectorAll("button")]
          .find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!
          .click(),
      );
    let resolve!: (value: unknown) => void;
    const action = vi.fn();
    mutate.mockReset();
    confirm.mockReset();
    mutate.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    try {
      act(() =>
        root.render(
          <ProviderDraftGuard>
            <Capture />
            <TextGeneratorsSettings
              environment={environment}
              settings={settings}
              providers={[]}
              canManage
            />
          </ProviderDraftGuard>,
        ),
      );
      press("Work");
      act(() => {
        const input = container.querySelector(
          'input[aria-label="Display name"]',
        )! as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "Draft",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      press(operation);
      if (operation === "Remove") act(() => confirm.mock.lastCall![0].onConfirm());
      confirm.mockClear();
      act(() => {
        guard.run(action);
        guard.run(action);
      });
      press("Request sheet close");
      expect(action).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      await act(async () => resolve({ _tag: "Failure", cause: "failed" }));
      expect(
        (container.querySelector('input[aria-label="Display name"]') as HTMLInputElement).value,
      ).toBe("Draft");
      act(() => guard.run(action));
      expect(confirm).toHaveBeenCalledTimes(1);
      act(() => confirm.mock.lastCall![0].onCancel());
      mutate.mockResolvedValueOnce({ _tag: "Success", value: {} });
      await act(async () => press("Save"));
      expect(container.querySelector('input[aria-label="Display name"]')).toBeNull();
      expect(guard.protected).toBe(false);
      act(() => guard.run(action));
      expect(action).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }
  },
);
