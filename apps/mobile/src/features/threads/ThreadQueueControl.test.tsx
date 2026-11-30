import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type DelegationProfile,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, state } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  state: {
    profiles: [] as DelegationProfile[],
    delegate: vi.fn().mockResolvedValue({ _tag: "Success", value: { childThreadId: null } }),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-gesture-handler", () => ({ GestureHandlerRootView: Slot }));
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({ default: Slot }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "test-uuid" }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../lib/assetImageSource", () => ({ assetImageSource: () => ({ uri: "" }) }));
vi.mock("gt-react-native", () => ({
  msg: (text: string) => text,
  useGT: () => (text: string) => text,
  useMessages: () => (text: string) => text,
}));
vi.mock("../../lib/useUiTranslation", () => ({
  useUiTranslation: () => (text: string) => text,
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({ "--color-sheet": "#000000" }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { kind?: string; value?: unknown }) => {
    if (atom.kind === "config") {
      return {
        environment: { capabilities: { queuedRunDelegation: true } },
        settings: { delegationProfiles: state.profiles },
      };
    }
    return atom.value;
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ kind: "config" }),
    scheduledTasksLive: () => null,
  },
}));
vi.mock("../../state/threads", () => {
  const runId = RunId.make("run:queued");
  const messageId = MessageId.make("message:queued");
  const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
  return {
    threadEnvironment: {
      promoteQueuedRun: "promote",
      cancelQueuedRun: "cancel",
      resumeThreadQueue: "resume",
      delegateQueuedRun: Object.assign(() => {}, {
        kind: "delegate",
        permissionAtom: () => ({ value: true }),
      }),
      snapshotAtom: () => ({ value: null }),
    },
    environmentThreadDetails: {
      queueWorkflowAtom: () => ({
        value: {
          canDelegate: true,
          canPromoteToSteer: false,
          canSendNow: false,
          isHeld: false,
          queuedRuns: [
            {
              run: {
                id: runId,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              },
              messageId,
              text: "Audit the queue",
              attachments: [],
              context: undefined,
              message: {
                id: messageId,
                threadId: ThreadId.make("thread:main"),
                runId,
                nodeId: null,
                role: "user",
                createdBy: "user",
                creationSource: "mobile",
                text: "Audit the queue",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        },
      }),
      pendingRequestsAtom: () => ({ value: { userInputs: [] } }),
      quietThreadAtom: () => ({ value: null }),
      statusAtom: () => ({ value: "ready" }),
      queuedCountAtom: () => ({ value: 1 }),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    typeof command === "function" &&
    "kind" in command &&
    (command as { kind?: string }).kind === "delegate"
      ? state.delegate
      : vi.fn(),
}));
vi.mock("../../state/queued-run-edit", () => ({
  beginQueuedRunEdit: vi.fn(),
  useQueuedRunEdit: () => null,
}));
vi.mock("../../state/entities", () => ({ useQuietThreadShell: () => null }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/assets", () => ({ useAssetUrl: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" data-button-label={label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    accessibilityLabel,
    actions,
    onPressAction,
    children,
  }: {
    accessibilityLabel?: string;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => (
    <div data-menu={accessibilityLabel}>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-menu-action={action.id}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));

import { ThreadQueueSheet } from "./ThreadQueueControl";

it("disables queued delegation when the selected agent profile is deleted", async () => {
  state.delegate.mockClear();
  state.profiles = [
    {
      id: "reviewer",
      name: "Reviewer",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    },
  ];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const route = {
    params: {
      environmentId: EnvironmentId.make("env:mobile"),
      threadId: ThreadId.make("thread:main"),
    },
  } as never;

  const renderSheet = () =>
    act(async () => {
      root.render(<ThreadQueueSheet route={route} />);
    });

  try {
    await renderSheet();

    const selectReviewer = container.querySelector<HTMLButtonElement>(
      '[data-menu="Delegation agent"] [data-menu-action="profile:reviewer"]',
    )!;
    await act(async () => {
      selectReviewer.click();
    });

    const delegateButton = () =>
      container.querySelector<HTMLButtonElement>('[data-button-label="Delegate to new agent"]')!;
    expect(delegateButton().disabled).toBe(false);

    // Delete the chosen profile on the server and re-render.
    state.profiles = [];
    await renderSheet();

    expect(container.textContent).toContain("Unavailable agent");
    expect(delegateButton().disabled).toBe(true);
    await act(async () => {
      delegateButton().click();
    });
    expect(state.delegate).not.toHaveBeenCalled();

    // Switching back to Follow current thread re-enables delegation.
    const selectCurrent = container.querySelector<HTMLButtonElement>(
      '[data-menu="Delegation agent"] [data-menu-action="current"]',
    )!;
    await act(async () => {
      selectCurrent.click();
    });
    expect(delegateButton().disabled).toBe(false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
