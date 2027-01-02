// oxlint-disable t3code/no-mock-soup-in-tests -- renders BotBriefSheet and BotBriefHomeScreen in jsdom against mocked React Native primitives and atom commands.
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DraftComposerImageAttachment } from "../../lib/composerImages";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    barOverlap: 56,
    bottomClearance: 92,
    keyboardOpen: false,
    appReturning: false,
    configuredTargets: undefined as
      | ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly label: string;
          readonly settings: Record<string, unknown>;
        }>
      | undefined,
    targets: [] as ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly settings: Record<string, unknown>;
    }>,
    workspaceEnvironments: [] as ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly isEnabled: boolean;
      readonly connectionState: string;
      readonly environmentLabel: string;
    }>,
    excludedEnvironmentIds: new Set<EnvironmentId>(),
    clearEnvironmentFilter: vi.fn(),
    overviewsByEnv: new Map<EnvironmentId, unknown>(),
    threadShells: [] as ReadonlyArray<unknown>,
    projects: [] as ReadonlyArray<unknown>,
    canManageByEnv: new Map<string, boolean>(),
    commands: {} as Record<string, ReturnType<typeof vi.fn>>,
    appendDraft: vi.fn(),
    appendAttachments: vi.fn(() => 0),
    pickComposerImages: vi.fn<
      () => Promise<{
        readonly images: ReadonlyArray<DraftComposerImageAttachment>;
        readonly error: string | null;
      }>
    >(async () => ({ images: [], error: null })),
    removePersistedFile: vi.fn(async (_uri: string) => undefined),
    dispatch: vi.fn(),
    setPreferredBotEnvironmentId: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div className={className} style={style as never}>
      {children}
    </div>
  ),
  Image: ({
    source,
    accessibilityLabel,
  }: {
    source?: { readonly uri?: string };
    accessibilityLabel?: string;
  }) => <img src={source?.uri} alt={accessibilityLabel ?? ""} />,
  ScrollView: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { readonly selected?: boolean; readonly expanded?: boolean };
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: mocks.dispatch }),
  StackActions: {
    push: (name: string, params?: object) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({
    children,
    automaticOffset,
    behavior,
  }: {
    children?: ReactNode;
    automaticOffset?: boolean;
    behavior?: string;
  }) => (
    <div
      data-testid="keyboard-avoiding"
      data-automatic-offset={String(automaticOffset === true)}
      data-behavior={behavior}
    >
      {children}
    </div>
  ),
  useKeyboardState: (selector: (state: { readonly height: number }) => unknown) =>
    selector({ height: mocks.keyboardOpen ? 300 : 0 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 44, right: 0, bottom: 20, left: 0 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    const labelEntry = (atom as { readonly label?: readonly [string, unknown] } | null | undefined)
      ?.label;
    const label = Array.isArray(labelEntry) ? labelEntry[0] : "";
    if (label === "app-returning") {
      return mocks.appReturning;
    }
    if (typeof label === "string" && label.startsWith("mobile-bot:multi-env-permissions:")) {
      const raw = label.slice("mobile-bot:multi-env-permissions:".length);
      const ids = raw === "" ? [] : raw.split("\n");
      return new Map(
        ids.map((id) => [
          id,
          {
            canAct: true,
            canDismiss: true,
            canMutateWorkItem: true,
            canRefreshDelivery: true,
            canCreateMcm: true,
            canSkipRelease: true,
            canConfirmIssueCreate: true,
            canActOnTriage: true,
            canRespondToRuntimeRequest: true,
            canManageSupervision: mocks.canManageByEnv.has(id)
              ? (mocks.canManageByEnv.get(id) ?? false)
              : true,
          },
        ]),
      );
    }
    return true;
  },
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: ({ kind }: { readonly kind: string }) => <i data-machine-kind={kind} />,
}));
vi.mock("../../components/GlobalEnvironmentPickerSheet", () => ({
  GlobalEnvironmentPill: ({ compact }: { compact?: boolean }) => (
    <div data-testid="global-env-pill" data-compact={String(compact === true)} />
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-testid="spinner" />,
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({
    title,
    titleContent,
    trailing,
  }: {
    title: string;
    titleContent?: ReactNode;
    trailing?: ReactNode;
  }) => (
    <div data-testid="app-bar" data-title={title}>
      {titleContent}
      {trailing}
    </div>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    placeholder,
    editable,
    multiline,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    value?: string;
    placeholder?: string;
    editable?: boolean;
    multiline?: boolean;
    onChangeText?: (value: string) => void;
  }) => (
    <textarea
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      data-multiline={String(multiline === true)}
      disabled={editable === false}
      value={value}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
  }: {
    label: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    loading?: boolean;
  }) => (
    <button disabled={disabled || loading === true} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({
    title,
    detail,
    action,
  }: {
    title: string;
    detail: string;
    action?: ReactNode;
  }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{detail}</span>
      {action}
    </div>
  ),
}));
vi.mock("../../components/ui/Menu", () => {
  type MockAction = {
    readonly id?: string;
    readonly title: string;
    readonly subactions?: ReadonlyArray<MockAction>;
  };
  const flatten = (items: ReadonlyArray<MockAction>): ReadonlyArray<MockAction> =>
    items.flatMap((item) => (item.subactions ? flatten(item.subactions) : [item]));
  return {
    Menu: ({
      actions,
      onPressAction,
      children,
    }: {
      actions: ReadonlyArray<MockAction>;
      onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
      children?: ReactNode;
    }) => (
      <div>
        {children}
        {flatten(actions).map((action) => (
          <button
            key={action.id ?? action.title}
            data-menu-action={action.id}
            onClick={() => onPressAction?.({ nativeEvent: { event: action.id ?? action.title } })}
          >
            {action.title}
          </button>
        ))}
      </div>
    ),
  };
});
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => (
    <div data-testid="screen-scroll-view">{children}</div>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div data-sheet-title={title}>{children}</div>
  ),
}));
vi.mock("../../components/ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (next: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={accessibilityLabel}
      aria-checked={value === true}
      disabled={disabled}
      onClick={() => onValueChange?.(!value)}
    >
      {accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/useBarInset", () => ({
  useBarOverlap: () => mocks.barOverlap,
}));
vi.mock("../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({
    colors: { "--color-foreground": "#181818" },
  }),
}));
vi.mock("../../i18n/formattingLocale", () => ({
  useFormattingLocale: () => "en-US",
}));
vi.mock("../../lib/composerImages", () => ({
  pickComposerImages: () => mocks.pickComposerImages(),
  removePersistedComposerAttachmentFile: (uri: string) => mocks.removePersistedFile(uri),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "receipt-1" }));
vi.mock("../../native/StackHeader", () => ({
  NativeStackScreenOptions: () => null,
}));
vi.mock("../../native/v5-workspace-context", async () => {
  const { createContext } = await import("react");
  return {
    NativeWorkspaceTabActivityContext: createContext<{
      readonly active: boolean;
      readonly headerOnly?: boolean;
    } | null>(null),
  };
});
vi.mock("../threads/TaskBudgetNotice", () => ({ TaskBudgetNotice: () => null }));
vi.mock("../../state/bot", () => ({
  useActiveBotTargets: () => mocks.targets,
  useConfiguredBotTargets: () => mocks.configuredTargets ?? mocks.targets,
  useActiveBotTarget: () => mocks.targets[0] ?? mocks.configuredTargets?.[0] ?? null,
  useActiveBotName: () => {
    const first = mocks.targets[0];
    return typeof first?.settings.botName === "string" ? first.settings.botName : "Bot";
  },
  useEffectiveBotPetStyle: () => "dewey",
  useAllConnectedBotOverviews: () => mocks.overviewsByEnv,
  setPreferredBotEnvironmentId: (envId: EnvironmentId | null) =>
    mocks.setPreferredBotEnvironmentId(envId),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  useQuietThreadShells: () => mocks.threadShells,
}));
vi.mock("../../state/global-environment-filter", () => ({
  filterVisibleEnvironments: <T extends { readonly environmentId: EnvironmentId }>(
    items: ReadonlyArray<T>,
    excluded: ReadonlySet<EnvironmentId>,
  ) => (excluded.size === 0 ? items : items.filter((item) => !excluded.has(item.environmentId))),
  useGlobalEnvironmentFilter: (knownIds: ReadonlyArray<EnvironmentId>) => {
    const excluded = new Set(
      [...mocks.excludedEnvironmentIds].filter((id) => knownIds.includes(id)),
    );
    const visibleIds = knownIds.filter((id) => !excluded.has(id));
    return {
      excludedEnvironmentIds: excluded,
      visibleEnvironmentIds: visibleIds,
      selectedSingleEnvironmentId:
        excluded.size > 0 && visibleIds.length === 1 ? (visibleIds[0] ?? null) : null,
      isFiltered: knownIds.length > 0 && visibleIds.length < knownIds.length,
      clearEnvironmentFilter: mocks.clearEnvironmentFilter,
    };
  },
}));
vi.mock("../../state/preferences", () => ({
  loadResizeImageAttachments: async () => true,
}));
vi.mock("../../state/server", () => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    serverEnvironment: {
      updateSettings: token("updateSettings"),
      ensureBot: token("ensureBot"),
      botWatchdogAction: token("watchdogAction"),
      botRouterDismissInboxItem: token("dismiss"),
      botRouterDismissInboxItems: token("dismissMany"),
      mutateWorkItem: token("mutateWorkItem"),
      refreshWorkItemDelivery: token("refreshDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      botRouterOverview: () => token("overview"),
    },
  };
});
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
  environmentSession: {},
}));
vi.mock("../../state/threads", () => ({
  appReturningAtom: { label: ["app-returning"] },
  threadEnvironment: {
    respondToApproval: { kind: "respondApproval" },
    respondToUserInput: { kind: "respondUserInput" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    mocks.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success", value: {} })),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: mocks.appendDraft,
  appendComposerDraftAttachments: mocks.appendAttachments,
  getComposerDraftSnapshot: () => ({ text: "" }),
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ environments: mocks.workspaceEnvironments }),
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabs: () => ({ bottomClearance: mocks.bottomClearance }),
}));
vi.mock("./BotMemorySheet", () => ({
  BotMemorySheet: ({
    environmentId,
    onClose,
  }: {
    environmentId: EnvironmentId;
    onClose: () => void;
  }) => (
    <div data-testid="bot-memory-sheet" data-env={environmentId}>
      <button onClick={onClose}>close memory</button>
    </div>
  ),
}));
vi.mock("./BotPetIcon", () => ({
  BotPetIcon: ({ visualState }: { visualState?: string }) => (
    <span data-testid="bot-pet-icon" data-visual-state={visualState} />
  ),
}));

import { resetBotQuickInvokeDraftStoreForTest } from "../../state/botQuickInvokeDrafts";
import { BotBriefHomeScreen } from "./BotBriefHomeScreen";
import { BotBriefSheet } from "./BotBriefSheet";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const BOT_A = ThreadId.make("bot-a");
const BOT_B = ThreadId.make("bot-b");
const THREAD_A = ThreadId.make("thread-a");
const PROJECT_A = ProjectId.make("proj-a");

const baseSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  botEnabled: true,
  botGlobalSupervision: true,
  botAutoRemediate: true,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.barOverlap = 56;
  mocks.bottomClearance = 92;
  mocks.keyboardOpen = false;
  mocks.appReturning = false;
  mocks.configuredTargets = undefined;
  mocks.excludedEnvironmentIds = new Set();
  mocks.clearEnvironmentFilter.mockClear();
  resetBotQuickInvokeDraftStoreForTest();
  mocks.targets = [
    {
      environmentId: ENV_A,
      label: "Local Mac",
      settings: { ...baseSettings, botName: "Alpha", botThreadId: BOT_A },
    },
    {
      environmentId: ENV_B,
      label: "Build Box",
      settings: { ...baseSettings, botName: "Beta", botThreadId: null },
    },
  ];
  mocks.workspaceEnvironments = [
    {
      environmentId: ENV_A,
      isEnabled: true,
      connectionState: "connected",
      environmentLabel: "Local Mac",
    },
    {
      environmentId: ENV_B,
      isEnabled: true,
      connectionState: "connected",
      environmentLabel: "Build Box",
    },
  ];
  mocks.overviewsByEnv = new Map([
    [
      ENV_A,
      {
        botThreadId: BOT_A,
        inboxItems: [
          {
            id: "triage:a1",
            kind: "triage_proposal",
            targetThreadId: null,
            targetTitle: "Local issue triage",
            laneThreadId: null,
            summary: "",
            detail: null,
            requestId: null,
            createdAt: "2026-01-01T00:00:00Z",
            resolvedAt: null,
            triage: {
              projectId: PROJECT_A,
              projectTitle: "App",
              tracker: "github",
              host: "github.com",
              scope: "repo",
              issueKey: "101",
              displayKey: "#101",
              issueUrl: "https://github.com/acme/app/issues/101",
              title: "Local issue triage",
              problemSummary: "Needs clarity",
              suspectedFiles: [],
              missingInfo: "",
              clarificationPrompt: "",
            },
          },
        ],
        lanes: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    [
      ENV_B,
      {
        botThreadId: null,
        inboxItems: [
          {
            id: "approval:b1",
            kind: "approval",
            targetThreadId: THREAD_A,
            requestThreadId: THREAD_A,
            targetTitle: "Remote deploy approval",
            laneThreadId: null,
            summary: "Approve deploy",
            detail: null,
            requestId: null,
            createdAt: "2026-01-01T00:01:00Z",
            resolvedAt: null,
            approval: {
              requestId: "req-1",
              requestKind: "command",
              prompt: "deploy --prod",
              responseCapability: "live",
            },
          },
        ],
        lanes: [],
        updatedAt: "2026-01-01T00:01:00Z",
      },
    ],
  ]);
  mocks.threadShells = [];
  mocks.projects = [];
  mocks.canManageByEnv = new Map();
  mocks.commands = {};
  mocks.appendDraft.mockClear();
  mocks.appendAttachments.mockClear();
  mocks.appendAttachments.mockReturnValue(0);
  mocks.pickComposerImages.mockReset();
  mocks.pickComposerImages.mockResolvedValue({ images: [], error: null });
  mocks.removePersistedFile.mockClear();
  mocks.dispatch.mockClear();
  mocks.setPreferredBotEnvironmentId.mockClear();
  mocks.alert.mockClear();
  mocks.confirm.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
});

const buttonByText = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    btn.textContent?.includes(text),
  );
const buttonByAria = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const typeHandoff = async (value: string) => {
  const input = container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Quick task handoff"]',
  )!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};

describe("BotBriefSheet", () => {
  it("applies barOverlap header padding, wraps in KeyboardAvoidingView, filters by machine, and submits multiline + image cross-machine handoff", async () => {
    const onClose = vi.fn();
    const onSelectEnvironment = vi.fn();
    const ensureBot = vi.fn(async () => ({ _tag: "Success", value: { threadId: BOT_B } }));
    mocks.commands.ensureBot = ensureBot;
    const sampleImage: DraftComposerImageAttachment = {
      id: "img-1",
      type: "image",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 1024,
      previewUri: "file:///docs/screenshot.png",
      fileUri: "file:///docs/screenshot.png",
    };
    mocks.pickComposerImages.mockResolvedValue({ images: [sampleImage], error: null });

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={BOT_A}
          onClose={onClose}
          onOpenThread={vi.fn()}
          onSelectEnvironment={onSelectEnvironment}
        />,
      ),
    );

    // Keyboard avoidance + translucent iOS bar overlap padding
    const kav = container.querySelector<HTMLElement>('[data-testid="keyboard-avoiding"]');
    expect(kav?.dataset.automaticOffset).toBe("true");
    expect(kav?.dataset.behavior).toBe("padding");
    const header = container.querySelector<HTMLElement>("div.border-b");
    expect(header?.style.paddingTop).toBe("68px");

    // All machines groups items by environment without duplicating inline machine tags.
    expect(container.textContent).toContain("Local issue triage");
    expect(container.textContent).toContain("Remote deploy approval");
    expect(buttonByAria("Brain")).toBeNull();
    act(() => buttonByAria("Build Box, 1 pending")!.click());
    expect(container.textContent).not.toContain("Local issue triage");
    expect(container.textContent).toContain("Remote deploy approval");

    // Attach image and verify thumbnail renders
    await act(async () => buttonByAria("Attach images")!.click());
    expect(container.querySelector('img[alt="screenshot.png"]')).not.toBeNull();

    // Quick handoff to ENV_B calls ensureBot (botThreadId === null), stages multiline text + image, switches env, and closes sheet.
    const input = await typeHandoff("Check build box logs\nLine two");
    expect(input.dataset.multiline).toBe("true");
    await act(async () => buttonByAria("Send")!.click());

    expect(ensureBot).toHaveBeenCalledWith({ environmentId: ENV_B, input: {} });
    expect(mocks.appendDraft).toHaveBeenCalledWith(
      `${ENV_B}:${BOT_B}`,
      "Check build box logs\nLine two",
    );
    expect(mocks.appendAttachments).toHaveBeenCalledWith(`${ENV_B}:${BOT_B}`, [sampleImage]);
    expect(onSelectEnvironment).toHaveBeenCalledWith(ENV_B);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("dismisses the Brief sheet when Clarify drafts into the already-open Bot thread", async () => {
    const onClose = vi.fn();
    const onOpenThread = vi.fn();
    mocks.commands.actOnTriage = vi.fn(async () => ({
      _tag: "Success",
      value: {
        ok: true,
        action: "clarify",
        threadId: BOT_A,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: "Ask user about scope.",
        message: null,
      },
    }));

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={BOT_A}
          onClose={onClose}
          onOpenThread={onOpenThread}
        />,
      ),
    );

    const clarifyButton = container.querySelector<HTMLButtonElement>(
      'button[data-menu-action="clarify"]',
    )!;
    await act(async () => clarifyButton.click());

    expect(mocks.appendDraft).toHaveBeenCalledWith(`${ENV_A}:${BOT_A}`, "Ask user about scope.");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it("persists quick handoff drafts per invoking thread across reopen and clears after submit", async () => {
    const THREAD_B = ThreadId.make("thread-b");
    const handoffValue = () =>
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Quick task handoff"]')
        ?.value;

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_A}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    await typeHandoff("Draft for thread A");
    act(() => root.render(null));

    // Reopen on thread A -> restored
    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_A}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(handoffValue()).toBe("Draft for thread A");

    // Open on thread B -> independent empty draft
    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_B}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(handoffValue()).toBe("");
    await typeHandoff("Draft for thread B");

    // Return to thread A and submit -> clears thread A while keeping thread B
    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_A}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(handoffValue()).toBe("Draft for thread A");
    await act(async () => buttonByAria("Send")!.click());

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_A}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(handoffValue()).toBe("");

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={THREAD_B}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(handoffValue()).toBe("Draft for thread B");
  });

  it("clears the migrated thread draft when ensureBot resolves currentThreadId during submit", async () => {
    let resolveEnsure!: (value: { _tag: "Success"; value: { threadId: ThreadId } }) => void;
    mocks.commands.ensureBot = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveEnsure = resolve;
        }),
    );

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_B}
          currentThreadId={null}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    await typeHandoff("Draft typed before ensureBot");

    const submitPromise = act(async () => {
      buttonByAria("Send")!.click();
    });

    // While ensureBot is in flight, currentThreadId resolves and migrates env:ENV_B -> thread:ENV_B:BOT_B.
    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_B}
          currentThreadId={BOT_B}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Quick task handoff"]')
        ?.value,
    ).toBe("Draft typed before ensureBot");

    resolveEnsure({ _tag: "Success", value: { threadId: BOT_B } });
    await submitPromise;

    // Reopening with the resolved Bot thread must start empty (migrated key was cleared).
    act(() => root.render(null));
    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_B}
          currentThreadId={BOT_B}
          onClose={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      ),
    );
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Quick task handoff"]')
        ?.value,
    ).toBe("");
  });
});

describe("BotBriefHomeScreen", () => {
  it("renders masthead, global env pill, explicit Chat button, and Supervision in More without a duplicate handoff bar", () => {
    act(() => root.render(<BotBriefHomeScreen />));

    expect(container.querySelector('[data-testid="global-env-pill"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="bot-pet-icon"]')?.getAttribute("data-visual-state"),
    ).toBe("attention");
    expect(container.textContent).toContain("2 decisions waiting");
    expect(container.textContent).toContain("Local issue triage");
    expect(container.textContent).toContain("Remote deploy approval");

    // Top-right Chat button is the single entry to Bot chat; no duplicate handoff input or Brain tab.
    expect(buttonByAria("Attach images")).toBeNull();
    expect(buttonByAria("Send")).toBeNull();
    expect(container.querySelector('textarea[aria-label="Quick task handoff"]')).toBeNull();
    expect(buttonByAria("Brain")).toBeNull();

    // Explicit Chat button pushes Bot route for active environment
    act(() => buttonByAria("Chat")!.click());
    expect(mocks.setPreferredBotEnvironmentId).toHaveBeenCalledWith(ENV_A);
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      payload: { name: "Bot", params: { environmentId: ENV_A } },
    });

    // Supervision stays reachable from the header More menu.
    mocks.dispatch.mockClear();
    act(() =>
      container.querySelector<HTMLButtonElement>('button[data-menu-action="supervision"]')!.click(),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      payload: { name: "BotSupervision", params: { environmentId: ENV_A, botName: "Alpha" } },
    });
  });

  it("renders active supervised threads with mixed pending/active summary without redundant body links", () => {
    mocks.projects = [{ environmentId: ENV_A, id: PROJECT_A, title: "t3code", isScratch: false }];
    mocks.threadShells = [
      {
        environmentId: ENV_A,
        id: THREAD_A,
        projectId: PROJECT_A,
        title: "Refactor auth flow",
        branch: "feat/auth",
        archivedAt: null,
        deletedAt: null,
        handoff: null,
        settledOverride: null,
        settledAt: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: THREAD_A,
        },
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        updatedAt: "2026-01-01T00:05:00Z",
        pullRequests: [],
        source: { status: "running" },
      },
    ];

    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.textContent).toContain("2 decisions waiting · 1 active");
    expect(buttonByAria("Decisions")).toBeNull();
    expect(buttonByAria("Active")).toBeNull();
    expect(container.textContent).toContain("Refactor auth flow");
    expect(container.textContent).toContain("t3code");
    expect(container.textContent).toContain("feat/auth");

    act(() => buttonByAria("Refactor auth flow")!.click());
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      payload: { name: "Thread", params: { environmentId: ENV_A, threadId: THREAD_A } },
    });

    // In single-machine view, redundant body links are omitted because Chat and Supervision live in the header.
    mocks.excludedEnvironmentIds = new Set([ENV_B]);
    act(() => root.render(<BotBriefHomeScreen />));
    expect(buttonByAria("Mission & supervision")).toBeNull();
    expect(buttonByAria("Open Alpha chat")).toBeNull();
  });

  it("filters decisions by global environment filter and offers recovery when all Bot environments are hidden", () => {
    mocks.excludedEnvironmentIds = new Set([ENV_B]);
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.textContent).toContain("Local issue triage");
    expect(container.textContent).not.toContain("Remote deploy approval");
    expect(container.textContent).toContain("1 decision waiting");

    // Exclude both Bot environments -> shows filtered empty state with Show all environments CTA
    mocks.excludedEnvironmentIds = new Set([ENV_A, ENV_B]);
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toContain(
      "No Bot environments shown",
    );
    act(() => buttonByText("Show all environments")!.click());
    expect(mocks.clearEnvironmentFilter).toHaveBeenCalledTimes(1);
  });

  it("shows Assistant unavailable empty state with Bot settings action when Bot is disabled everywhere", () => {
    mocks.targets = [];
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toContain(
      "Assistant unavailable",
    );
    act(() => buttonByText("Bot settings")!.click());
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      payload: { name: "SettingsBot", params: { environmentId: undefined } },
    });
  });

  it("shows spinner instead of Assistant unavailable during foreground reconnect when a Bot target exists", () => {
    const existingTargets = mocks.targets;
    mocks.appReturning = true;
    mocks.targets = [];
    mocks.configuredTargets = existingTargets;
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')).toBeNull();
  });

  it("shows spinner during staggered reconnect when an excluded Bot host connects before a visible one", () => {
    const [targetA, targetB] = mocks.targets;
    mocks.appReturning = true;
    mocks.excludedEnvironmentIds = new Set([ENV_A]);
    mocks.targets = [targetA!];
    mocks.configuredTargets = [targetA!, targetB!];
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')).toBeNull();
  });

  it("shows filtered empty state immediately during foreground return when all Bot hosts are excluded", () => {
    const existingTargets = mocks.targets;
    mocks.appReturning = true;
    mocks.excludedEnvironmentIds = new Set([ENV_A, ENV_B]);
    mocks.targets = [];
    mocks.configuredTargets = existingTargets;
    act(() => root.render(<BotBriefHomeScreen />));
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
    expect(container.querySelector('[data-testid="empty-state"]')?.textContent).toContain(
      "No Bot environments shown",
    );
  });

  it("renders briefing latest message, hides blank markdown, expands detail, dismisses updates, and folds stale quiet machines", async () => {
    vi.useFakeTimers();
    try {
      const nowMs = Date.parse("2026-08-20T12:00:00.000Z");
      vi.setSystemTime(nowMs);
      const nowIso = "2026-08-20T12:00:00.000Z";
      const staleIso = "2026-08-18T12:00:00.000Z";
      const dismissMany = vi.fn(async () => ({
        _tag: "Success",
        value: { ok: true, dismissedIds: ["brief:1"] },
      }));
      mocks.commands.dismissMany = dismissMany;
      mocks.overviewsByEnv = new Map([
        [
          ENV_A,
          {
            botThreadId: BOT_A,
            latestRouterMessage: {
              role: "assistant",
              text: "Fresh summary from Alpha",
              createdAt: nowIso,
            },
            inboxItems: [
              {
                id: "brief:1",
                kind: "briefing",
                targetThreadId: null,
                targetTitle: "Release summary",
                laneThreadId: null,
                summary: "All checks green",
                detail: "Full rollout notes for release 1.2",
                requestId: null,
                createdAt: nowIso,
                resolvedAt: null,
              },
            ],
            lanes: [],
            updatedAt: nowIso,
          },
        ],
        [
          ENV_B,
          {
            botThreadId: BOT_B,
            latestRouterMessage: {
              role: "assistant",
              text: "Stale message from Build Box",
              createdAt: staleIso,
            },
            inboxItems: [],
            lanes: [],
            updatedAt: nowIso,
          },
        ],
      ]);

      act(() => root.render(<BotBriefHomeScreen />));
      expect(container.textContent).toContain("Fresh summary from Alpha");
      expect(container.textContent).toContain("Release summary");
      expect(container.textContent).toContain("All checks green");
      expect(container.textContent).toContain("Standing by");
      expect(container.textContent).not.toContain("Stale message from Build Box");

      // Expand briefing detail disclosure.
      const detailsButton = buttonByText("Details");
      expect(detailsButton).toBeDefined();
      act(() => detailsButton!.click());
      expect(container.textContent).toContain("Full rollout notes for release 1.2");

      // Dismiss update row.
      await act(async () => buttonByAria("Dismiss update")!.click());
      expect(dismissMany).toHaveBeenCalledWith({
        environmentId: ENV_A,
        input: { itemIds: ["brief:1"] },
      });

      // Empty markdown latestRouterMessage must not render a card.
      mocks.overviewsByEnv = new Map([
        [
          ENV_A,
          {
            botThreadId: BOT_A,
            latestRouterMessage: {
              role: "assistant",
              text: "```\n```",
              createdAt: nowIso,
            },
            inboxItems: [],
            lanes: [],
            updatedAt: nowIso,
          },
        ],
        [
          ENV_B,
          {
            botThreadId: BOT_B,
            latestRouterMessage: {
              role: "assistant",
              text: "```\n```",
              createdAt: nowIso,
            },
            inboxItems: [],
            lanes: [],
            updatedAt: nowIso,
          },
        ],
      ]);
      act(() => root.render(<BotBriefHomeScreen />));
      expect(container.textContent).not.toContain("Latest from");
      expect(container.textContent).toContain("Standing by");
    } finally {
      vi.useRealTimers();
    }
  });
});
