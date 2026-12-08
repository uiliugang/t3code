import {
  EnvironmentId,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { translateUi } from "@t3tools/shared/uiLocale";

const h = vi.hoisted(() => ({
  choose: vi.fn(),
  close: vi.fn(),
  alert: vi.fn(),
  confirm: vi.fn(),
  models: [
    { id: "openai/whisper-large-v3-turbo", name: "Whisper Large" },
    { id: "openai/whisper-1", name: "Whisper 1" },
  ],
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) => {
    switch (atom) {
      case "connection":
        return {};
      case "keys":
        return AsyncResult.success({ openai: false, xai: false, openrouter: true });
      case "models":
        return AsyncResult.success({ models: h.models });
      default:
        return AsyncResult.success(null);
    }
  },
  useAtomRefresh: () => () => {},
}));
vi.mock("gt-react-native", () => ({
  useMessages: () => (message: string) => message,
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TextInput: () => <input />,
}));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (message: string, values?: Record<string, string>) =>
    translateUi("en", message, values),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => false,
}));
vi.mock("@t3tools/client-runtime/state/server", () => ({
  hasFeatureFlag: () => false,
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  setCloudSpeechKey: vi.fn(),
}));
vi.mock("@t3tools/client-runtime/secret-request", () => ({
  configuredSecretSources: () => [],
  secretRequestReference: () => undefined,
}));
vi.mock("../voice-input/voiceDestination", () => ({
  cloudVoiceConnectionAtom: () => "connection",
  cloudVoiceKeysAtom: () => "keys",
  cloudVoiceModelsAtom: (id: string | null) => (id === null ? "models-disabled" : "models"),
  chooseVoiceDestination: h.choose,
  pendingCloudVoiceChoice: () => () => {},
  runSpeech: async () => {},
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: h.alert,
  confirm: h.confirm,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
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
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    description,
    onPress,
    disabled,
  }: {
    label: string;
    description?: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
      {description ? ` · ${description}` : ""}
    </button>
  ),
}));
vi.mock("../../components/ui/Chip", () => ({
  Chip: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({
    title,
    footer,
    children,
  }: {
    title?: string;
    footer?: string;
    children?: ReactNode;
  }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {children}
      {footer ? <footer>{footer}</footer> : null}
    </section>
  ),
}));

import { CloudVoiceChoice } from "./CloudVoiceSection";

const environmentId = EnvironmentId.make("local");
const environment = {
  environmentId,
  label: "Local",
  serverConfig: { settings: {} },
} as never;

const activeModel = {
  kind: "cloud" as const,
  environmentId,
  provider: "openrouter" as CloudSpeechProvider,
  model: "openai/whisper-large-v3-turbo" as CloudSpeechModelId,
};

function mount(active: typeof activeModel | null) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const press = (label: string) => {
    const button = [...container.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.startsWith(label),
    );
    expect(button, label).toBeDefined();
    act(() => button!.click());
  };
  act(() =>
    root.render(
      <CloudVoiceChoice environment={environment} active={active} open onOpenChange={h.close} />,
    ),
  );
  return {
    container,
    press,
    dispose() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("loads OpenRouter models when the provider is opened before it is enabled", () => {
  h.choose.mockReset();
  h.close.mockReset();
  const screen = mount(null);
  try {
    screen.press("OpenRouter");
    expect(screen.container.textContent).toContain("Whisper Large");
    expect(screen.container.textContent).not.toContain("Loading transcription models");
  } finally {
    screen.dispose();
  }
});

it("saves a model change after OpenRouter is already enabled, without writing settings", () => {
  h.choose.mockReset();
  h.close.mockReset();
  const screen = mount(activeModel);
  try {
    screen.press("OpenRouter");
    screen.press("Whisper 1");
    screen.press("Save");
    expect(h.choose).toHaveBeenCalledWith(environmentId, "openrouter", "openai/whisper-1");
    expect(h.close).toHaveBeenCalledWith(false);
  } finally {
    screen.dispose();
  }
});
