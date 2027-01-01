import { StackActions, useNavigation } from "@react-navigation/native";
import type { StaticScreenProps } from "@react-navigation/native";
import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { filterNonBotProjects } from "@t3tools/client-runtime/bot";
import { botLedgerItemDisplayStatus } from "@t3tools/client-runtime/bot-ledger";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  requirementViewsMatch,
  savedViewNameError,
  type RequirementFilters,
  type SavedViewIdentity as SavedViewIdentitySchema,
} from "@t3tools/client-runtime/saved-views";
import { isMultiRootProject } from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  createRequirementBoardAtoms,
  RequirementBoardKey,
  RequirementOverviewKey,
  type EnvironmentRequirementEntry,
  type RequirementPagination,
} from "@t3tools/client-runtime/state/requirement-board";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveMeituanCodeMis } from "@t3tools/client-runtime/source-control-clients";
import {
  compareRequirementEntries,
  defaultMeituanDevEndDate,
  formatWorkItemDraftBody,
  MEITUAN_DEV_END_DATE_FIELD,
  mergeRequirementEntries,
  mergeWorkItemPages,
  prepareWorkItemCommandRetry,
  requirementGroups,
  requirementTrackerLabel,
  shortCommitSha,
  trackerCreateTargetKey,
  trackerCreateTargetLabel,
  trackerCreateTargets,
  supportsVerifiedRuns,
  verificationBadge,
  workItemBlockedByVerification,
  type RequirementSource,
  type TrackerCreateTarget,
} from "@t3tools/client-runtime/work-item";
import {
  BranchIssueError,
  CommandId,
  dedupeIssueSources,
  effectiveBotName,
  EnvironmentId,
  isMeituanServiceEnabled,
  issueSourceKey,
  parseBranchIssueUrl,
  ProjectId,
  RequirementIssueError,
  type DeliverySummary,
  type IssueMetadataInput,
  type IssueOption,
  type IssueProvider,
  type ThreadId,
  type WorkItemCommandInput,
  type WorkItemId,
  type WorkItemSource,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { use, useContext, useEffect, useRef, useState } from "react";
import {
  Keyboard,
  Linking,
  Platform,
  Pressable,
  View,
  type ScrollViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { GlobalEnvironmentPill } from "../../components/GlobalEnvironmentPickerSheet";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AndroidHeaderIconButton } from "../../components/ui/AndroidScreenHeader.android";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { appBarMenuItemsFromActions } from "../../components/ui/menuActionItems";
import { useHardwareBack } from "../../lib/backHandler";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import { useStableCallback } from "../../lib/useStableCallback";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";
import { uuidv4 } from "../../lib/uuid";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { setPreferredBotEnvironmentId } from "../../state/bot";
import {
  useEnvironmentServerConfig,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
  useThreadShell,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import { issueEnvironment } from "../../state/issues";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { appReturningAtom } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  appendComposerDraftText,
  getComposerDraftSnapshot,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { IssueRoute } from "../issues/IssueRouteScreen";
import { requirementLabelsAtom } from "../issues/issueListFilters";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useWorkspaceTabs } from "../layout/workspace/WorkspaceTabsContext";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { TaskDetail, TaskEditor, type WorkItemsRouteParams } from "../work-items/WorkItemsScreen";
import { DraftFillButton } from "./DraftFillButton";
import { IssuePicker } from "./IssuePicker";
import { RequirementDeliveryPanel } from "./RequirementDeliveryPanel";
import { Disclosure, ProjectTag, useRequirementGroups } from "./RequirementPrimitives";
import { RequirementTodoQuickComposer } from "./RequirementTodoQuickComposer";
import {
  DEFAULT_REQUIREMENT_FILTER_STATE,
  REQUIREMENT_BOARD_STAGES,
  applyRequirementFilterSelection,
  buildRequirementStageColumns,
  deliveryProgressFraction,
  findSelectedRequirementProject,
  isRequirementFilterCustomized,
  requirementProjectKey,
  type RequirementBoardStage,
  type RequirementFilterState,
  type RequirementProjectRef,
  type RequirementStageEntry,
} from "./requirementFilters";

type Target = {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  provider: IssueProvider;
  scope?: string;
  host?: string;
};
type SavedRequirementView = RequirementFilters & typeof SavedViewIdentitySchema.Type;
const EMPTY_SAVED_VIEWS: ReadonlyArray<SavedRequirementView> = [];
const decodeEnvironmentIds = Schema.decodeUnknownSync(Schema.Array(EnvironmentId));

const isBranchIssueError = Schema.is(BranchIssueError);
const isIssueError = Schema.is(RequirementIssueError);

const VERIFICATION_PILL_SURFACE = {
  success: "bg-adaptive-emerald-500-a12-a16",
  warning: "bg-warning",
  error: "bg-danger",
  info: "bg-subtle",
} as const;

const VERIFICATION_PILL_TEXT = {
  success: "text-adaptive-emerald-700-300",
  warning: "text-warning-foreground",
  error: "text-danger-foreground",
  info: "text-foreground-muted",
} as const;

const DELIVERY_STAGE_MESSAGES: Readonly<Record<DeliverySummary["progress"], string>> = {
  needs_confirmation: msg("Needs confirmation"),
  awaiting_merge: msg("Awaiting merge"),
  awaiting_plan: msg("Awaiting release plan"),
  awaiting_release: msg("Awaiting release"),
  partially_released: msg("Partially released"),
  delivery_complete: msg("Delivery complete"),
  delivery_exception: msg("Delivery exception"),
};

const rawBoardAtoms = createRequirementBoardAtoms({
  trackers: issueEnvironment.list,
  issues: sourceControlEnvironment.issues,
  workItemsLive: serverEnvironment.workItemsLive,
});

const stageOverviewAtoms = Atom.family((key: RequirementOverviewKey) =>
  Atom.make((get) => {
    const environments = key.environmentIds.map((environmentId) => {
      const pagination = key.pagination[environmentId] ?? { page: 1, cursors: [undefined] };
      const config = get(serverEnvironment.configValueAtom(environmentId));
      const settings = get(serverEnvironment.settingsValueAtom(environmentId));
      const data = get(
        rawBoardAtoms(
          new RequirementBoardKey({
            projectId: key.projectId,
            source: key.source,
            assignee: key.assignee,
            query: key.query,
            archived: key.archived,
            ...(key.labels?.length ? { labels: key.labels } : {}),
            ...(key.involvement ? { involvement: key.involvement } : {}),
            ...(key.issueState ? { issueState: key.issueState } : {}),
            ...(key.sort ? { sort: key.sort } : {}),
            ...pagination,
            environmentId,
            localSupported: config?.workItems === true,
            trackerSupported: config?.requirementIssueTrackers === true,
            meituanEnabled: isMeituanServiceEnabled(settings, "requirements"),
          }),
        ),
      );
      const issueEntries = mergeRequirementEntries(data.issuePages, [], new Map(), {
        source: key.source,
      });
      const trackedUrls = issueEntries.flatMap((entry) =>
        entry.kind === "issue"
          ? [parseBranchIssueUrl(entry.issue.url)?.url ?? entry.issue.url]
          : [],
      );
      const tracked = get(serverEnvironment.issueWorkItems(environmentId, trackedUrls));
      const combinedItems = mergeWorkItemPages([
        { items: data.items },
        { items: [...tracked.values()] },
      ]);
      const mergedEntries: EnvironmentRequirementEntry[] = mergeRequirementEntries(
        data.issuePages,
        data.items,
        tracked,
        key,
      ).map((entry) => ({
        ...entry,
        environmentId,
        key: JSON.stringify([environmentId, entry.key]),
      }));
      return {
        environmentId,
        ...data,
        items: combinedItems,
        issues: issueEntries,
        entries: mergedEntries,
        pagination,
      };
    });
    return {
      environments: environments.map(({ environmentId, items, issues }) => ({
        environmentId,
        items,
        issues,
      })),
      entries: environments
        .flatMap((environment) => environment.entries)
        .sort((left, right) => compareRequirementEntries(left, right, key.sort)),
      issuePages: environments.flatMap((environment) => environment.issuePages),
      scopes: environments.flatMap((environment) => environment.scopes),
      errors: environments.flatMap(({ environmentId, errors }) =>
        [...new Set(errors)].map((message) => ({ environmentId, message })),
      ),
      failures: environments.flatMap(({ environmentId, failures }) =>
        failures.map((failure) => ({ ...failure, environmentId })),
      ),
      atoms: environments.flatMap((environment) => environment.atoms),
      isPending: environments.some((environment) => environment.isPending),
      hasMore: environments.some(
        (environment) => environment.moreIssues || environment.nextCursor !== null,
      ),
      nextPagination: Object.fromEntries(
        environments.map(({ environmentId, pagination, moreIssues, nextCursor }) => [
          environmentId,
          {
            page: pagination.page + (moreIssues ? 1 : 0),
            cursors: nextCursor ? [...pagination.cursors, nextCursor] : pagination.cursors,
          },
        ]),
      ),
    };
  }),
);

interface EnvironmentBoardCapabilities {
  readonly workItemsSupported: boolean;
  readonly verifiedRuns: boolean;
  readonly ledgerActions: boolean;
  readonly canMutate: boolean;
  readonly canCompleteTodo: boolean;
  readonly canStartDelivery: boolean;
  readonly canConfirmScope: boolean;
  readonly botEnabled: boolean;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly canEnsureBot: boolean;
}

const environmentBoardCapabilitiesAtom = Atom.family((key: string) => {
  const ids = decodeEnvironmentIds(JSON.parse(key));
  return Atom.make((get) => {
    const capabilities = new Map<EnvironmentId, EnvironmentBoardCapabilities>();
    for (const environmentId of ids) {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      capabilities.set(environmentId, {
        workItemsSupported: config?.workItems === true,
        verifiedRuns: supportsVerifiedRuns(config?.environment?.capabilities),
        ledgerActions: config?.workItemLedgerActions === true,
        canMutate: get(serverEnvironment.mutateWorkItem.permissionAtom(environmentId)),
        canCompleteTodo: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "complete_todo",
          }),
        ),
        canStartDelivery: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "start_delivery",
          }),
        ),
        canConfirmScope: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "confirm_scope",
          }),
        ),
        botEnabled: config?.settings.botEnabled === true,
        botName: effectiveBotName(config?.settings.botName),
        botThreadId: config?.settings.botThreadId ?? null,
        canEnsureBot: get(serverEnvironment.ensureBot.permissionAtom(environmentId)),
      });
    }
    return capabilities;
  });
});

export function RequirementsScreen({
  route,
  workspace = false,
}: {
  route?: StaticScreenProps<WorkItemsRouteParams | undefined>["route"];
  workspace?: boolean;
}) {
  const { environments } = useEnvironments();
  const environmentId = route?.params?.environmentId ?? environments[0]?.environmentId;
  const selectTab = useSelectWorkspaceTab();
  useHardwareBack(workspace && !environmentId, () => {
    selectTab("threads");
    return true;
  });
  const gt = useGT();
  return environmentId ? (
    <UnifiedRequirementBoard
      key={`${environmentId}:${route?.params?.sourceMessageId ?? route?.params?.itemId ?? ""}`}
      workspace={workspace}
      environmentId={environmentId}
      initial={
        route?.params?.environmentId && route.params.environmentId !== environmentId
          ? undefined
          : route?.params
      }
    />
  ) : (
    <SettingsScreen
      workspaceRoot={workspace}
      title={gt`Board`}
      trailing={
        Platform.OS === "android" && workspace ? (
          <AndroidHeaderIconButton
            accessibilityLabel={gt`Settings`}
            icon="gearshape"
            onPress={() => selectTab("settings")}
          />
        ) : undefined
      }
    >
      <View className="flex-1 items-center justify-center px-5 py-12">
        <EmptyState
          variant="plain"
          icon="server.rack"
          title={gt`Requirements & deliveries`}
          detail={gt`Connect an environment and add a project to use the board.`}
        />
      </View>
    </SettingsScreen>
  );
}

function UnifiedRequirementBoard({
  workspace,
  environmentId: fallbackEnvironmentId,
  initial,
}: {
  workspace: boolean;
  environmentId: EnvironmentId;
  initial: WorkItemsRouteParams | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const workspaceTabs = useWorkspaceTabs();
  const headerOnly = use(NativeWorkspaceTabActivityContext)?.headerOnly === true;
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const selectTab = useSelectWorkspaceTab();
  const selectDetail = useSelectWorkspaceDetail();
  const nowMs = useNowMinuteMs(!headerOnly);
  const { environments } = useEnvironments();
  const enabledEnvironments = environments.filter((environment) => environment.entry.enabled);
  const serverConfigs = useServerConfigs();
  const threadShells = useQuietThreadShells(!headerOnly);
  const knownEnvironmentIds = enabledEnvironments.map((environment) => environment.environmentId);
  const globalEnvFilter = useGlobalEnvironmentFilter(knownEnvironmentIds);

  const [actionEnvironmentId, setActionEnvironmentId] = useState(fallbackEnvironmentId);
  const environmentId = actionEnvironmentId;
  const onlineEnvironments = enabledEnvironments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const visibleConfiguredEnvironments = filterVisibleEnvironments(
    enabledEnvironments,
    globalEnvFilter.excludedEnvironmentIds,
  );
  const visibleEnvironments = filterVisibleEnvironments(
    onlineEnvironments,
    globalEnvFilter.excludedEnvironmentIds,
  );
  const reconnecting =
    useAtomValue(appReturningAtom) &&
    visibleEnvironments.length === 0 &&
    visibleConfiguredEnvironments.length > 0;
  const allHiddenByFilter =
    globalEnvFilter.isFiltered && visibleConfiguredEnvironments.length === 0;
  const multiEnvironment = visibleEnvironments.length > 1;
  const allProjects = useProjects().filter(
    (project) => !project.isScratch && project.archivedAt === null,
  );
  const projects = allProjects.filter((project) =>
    visibleEnvironments.some((environment) => environment.environmentId === project.environmentId),
  );
  const projectNames = new Map(
    allProjects.map((project) => [requirementProjectKey(project), project.title]),
  );
  const environmentLabel = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label ?? id;

  const sourceThread = useThreadShell(
    initial?.sourceThreadId ? scopeThreadRef(environmentId, initial.sourceThreadId) : null,
  );
  const [selectedSource, setSource] = useState<RequirementSource>("all");
  const initialProjectId = initial?.projectId ?? sourceThread?.projectId ?? null;
  const [projectFilter, setProjectFilter] = useState<RequirementProjectRef | null>(
    initialProjectId
      ? {
          environmentId: sourceThread?.environmentId ?? fallbackEnvironmentId,
          projectId: initialProjectId,
        }
      : null,
  );
  const effectiveProjectFilter =
    projectFilter !== null &&
    visibleEnvironments.some((env) => env.environmentId === projectFilter.environmentId)
      ? projectFilter
      : null;
  const projectId = effectiveProjectFilter?.projectId ?? null;
  const selectableProjects = projects.filter(
    (project) =>
      !isMultiRootProject(project) ||
      (effectiveProjectFilter?.projectId === project.id &&
        effectiveProjectFilter.environmentId === project.environmentId),
  );
  const createProjects = projects.filter((project) => !isMultiRootProject(project));
  const queryEnvironmentId =
    effectiveProjectFilter?.environmentId ?? globalEnvFilter.selectedSingleEnvironmentId;
  const queryEnvironments = visibleEnvironments.filter(
    (environment) =>
      effectiveProjectFilter === null ||
      environment.environmentId === effectiveProjectFilter.environmentId,
  );
  const [assignee, setAssignee] = useState("me");
  const [queryText, setQueryText] = useState("");
  const query = useDebouncedValue(queryText.trim(), 180);
  const [archived, setArchived] = useState(false);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [view, setView] = useState<"board" | "list">("board");
  const [activeStage, setActiveStage] = useState<RequirementBoardStage>("todo");
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [pagination, setPagination] = useState<{ key: string; pages: RequirementPagination }>({
    key: "",
    pages: {},
  });

  const queryEnvironmentIds = queryEnvironments.map((environment) => environment.environmentId);
  const capabilitiesByEnv = useAtomValue(
    environmentBoardCapabilitiesAtom(JSON.stringify(queryEnvironmentIds)),
  );
  const meituanEnabled = queryEnvironments.some((environment) =>
    isMeituanServiceEnabled(environment.serverConfig?.settings, "requirements"),
  );
  const source = selectedSource === "meituan" && !meituanEnabled ? "all" : selectedSource;
  const unified = queryEnvironments.some((env) => env.serverConfig?.requirementIssueTrackers);
  const [picked, setPicked] = useAtom(requirementLabelsAtom);
  const labels =
    unified && !archived && source !== "meituan" && source !== "local" ? picked.labels : [];
  const filterKey = JSON.stringify([
    queryEnvironmentIds,
    labels,
    source,
    projectId,
    assignee,
    query,
    view === "list" ? archived : false,
  ]);
  if (pagination.key !== filterKey) setPagination({ key: filterKey, pages: {} });

  const config = useEnvironmentServerConfig(environmentId);
  const data = useAtomValue(
    stageOverviewAtoms(
      new RequirementOverviewKey({
        environmentIds: queryEnvironmentIds,
        labels,
        source,
        projectId,
        assignee,
        query,
        archived: view === "list" ? archived : false,
        pagination: pagination.key === filterKey ? pagination.pages : {},
      }),
    ),
  );
  const entries = data.entries;
  const stageData = buildRequirementStageColumns({
    environments: data.environments,
    projectNames,
    source,
    project: effectiveProjectFilter,
    query,
    includeHistory: includeHistory || archived,
    nowMs,
  });

  const errors = [
    ...data.errors.map((error) => `${environmentLabel(error.environmentId)}: ${error.message}`),
    ...data.failures.map(
      (failure) =>
        `${environmentLabel(failure.environmentId)} · ${projectNames.get(`${failure.environmentId}/${failure.projectId}`) ?? failure.projectId}: ${t(failure.reason)}`,
    ),
  ];

  const { collapsed, toggle } = useRequirementGroups();
  const canOperate = useAtomValue(serverEnvironment.mutateWorkItem.permissionAtom(environmentId));
  const mutate = useAtomCommand(serverEnvironment.mutateWorkItem, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const savedViewsReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const savedViews: ReadonlyArray<SavedRequirementView> = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.requirementSavedViews ?? EMPTY_SAVED_VIEWS)
    : EMPTY_SAVED_VIEWS;
  const [selectedSavedViewId, setSelectedSavedViewId] = useState<string | null>(null);
  const [savingView, setSavingView] = useState(false);

  const [busy, setBusy] = useState(false);
  const [rowBusyKey, setRowBusyKey] = useState<string | null>(null);
  const pending = useRef(false);
  const retries = useRef(new Map<string, CommandId>());
  const [selectedId, setSelectedId] = useState<WorkItemId | null>(initial?.itemId ?? null);
  const sourceRef = initial?.sourceThreadId
    ? {
        threadId: initial.sourceThreadId,
        title: initial.sourceTitle ?? sourceThread?.title ?? gt`Chat`,
        ...(initial.sourceMessageId ? { messageId: initial.sourceMessageId } : {}),
      }
    : undefined;
  const [creating, setCreating] = useState<{
    projectId: ProjectId;
    source?: WorkItemSource;
    description: string;
  } | null>(() => {
    const project = initial?.projectId ?? sourceThread?.projectId ?? projects[0]?.id;
    return initial?.sourceText && project
      ? {
          projectId: project,
          ...(sourceRef ? { source: sourceRef } : {}),
          description: initial.sourceText,
        }
      : null;
  });
  const detail = useEnvironmentQuery(
    selectedId && config?.workItems === true
      ? serverEnvironment.workItemsLive({ environmentId, input: { id: selectedId } })
      : null,
  );
  const scrollRef = useRef<ScrollViewInstance>(null);
  const listOffset = useRef(0);
  const pendingRestoreOffset = useRef<number | null>(null);
  const showItem = (id: WorkItemId) => {
    setSelectedId(id);
  };
  const back = () => {
    pendingRestoreOffset.current = listOffset.current;
    setCreating(null);
    setSelectedId(null);
  };
  useHardwareBack(workspace, () => {
    if (Keyboard.isVisible()) Keyboard.dismiss();
    else if (!busy) {
      if (createSheetOpen) setCreateSheetOpen(false);
      else if (creating || selectedId) back();
      else selectTab("threads");
    }
    return true;
  });

  const refresh = () => {
    for (const atom of data.atoms) registry.refresh(atom);
  };

  const runOnEnvironment = async (
    targetEnvironmentId: EnvironmentId,
    input: WorkItemCommandInput,
  ) => {
    if (
      pending.current ||
      !registry.get(serverEnvironment.mutateWorkItem.permissionAtom(targetEnvironmentId))
    )
      return null;
    const request = prepareWorkItemCommandRetry(input, retries.current);
    pending.current = true;
    setBusy(true);
    const response = await mutate({
      environmentId: targetEnvironmentId,
      input: request.input,
    }).finally(() => {
      pending.current = false;
      setBusy(false);
    });
    if (response._tag === "Failure") {
      if (input.type === "review" && input.decision === "accept") detail.refresh();
      if (!isAtomCommandInterrupted(response)) {
        Dialog.alert(
          gt`Could not update task`,
          errorDisplayMessage(squashAtomCommandFailure(response), m) ?? gt`Try again.`,
        );
      }
      return null;
    }
    retries.current.delete(request.key);
    refresh();
    return response.value.item;
  };
  const run = (input: WorkItemCommandInput) => runOnEnvironment(environmentId, input);

  const runRowAction = async (
    key: string,
    targetEnvironmentId: EnvironmentId,
    input: WorkItemCommandInput,
    errorTitle: string,
  ) => {
    if (rowBusyKey !== null || busy) return;
    setRowBusyKey(key);
    const response = await mutate({ environmentId: targetEnvironmentId, input });
    setRowBusyKey(null);
    if (response._tag === "Success") {
      refresh();
      return;
    }
    if (!isAtomCommandInterrupted(response)) {
      Dialog.alert(
        errorTitle,
        errorDisplayMessage(squashAtomCommandFailure(response), m) ?? gt`Try again.`,
      );
    }
  };

  const handOffToBot = async (
    targetEnvironmentId: EnvironmentId,
    busyKey: string,
    prompt: string,
  ) => {
    if (rowBusyKey !== null) return;
    const caps = capabilitiesByEnv.get(targetEnvironmentId);
    if (!caps?.botEnabled) return;
    let botThreadId = caps.botThreadId;
    const existingShell =
      botThreadId !== null
        ? (threadShells.find(
            (shell) => shell.environmentId === targetEnvironmentId && shell.id === botThreadId,
          ) ?? null)
        : null;
    const shellUsable =
      botThreadId !== null &&
      existingShell !== null &&
      existingShell.archivedAt === null &&
      existingShell.settledOverride !== "settled";
    if (!shellUsable) {
      if (!caps.canEnsureBot) {
        Dialog.alert(
          gt`Could not open ${{ name: caps.botName }}`,
          gt`This connection does not have permission to start Bot on this environment.`,
        );
        return;
      }
      setRowBusyKey(busyKey);
      const ensured = await ensureBot({ environmentId: targetEnvironmentId, input: {} });
      setRowBusyKey(null);
      if (ensured._tag !== "Success") {
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not hand off to ${{ name: caps.botName }}`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ?? gt`Try again.`,
          );
        }
        return;
      }
      botThreadId = ensured.value.threadId;
    }
    if (botThreadId === null) return;
    await waitForComposerDraftsLoaded();
    const draftKey = scopedThreadKey(targetEnvironmentId, botThreadId);
    const existing = getComposerDraftSnapshot(draftKey).text;
    appendComposerDraftText(draftKey, existing.trim() === "" ? prompt : `\n\n${prompt}`);
    setPreferredBotEnvironmentId(targetEnvironmentId);
    selectDetail({
      name: "Thread",
      params: { environmentId: targetEnvironmentId, threadId: botThreadId },
    });
  };

  const handOffWorkItemToBot = (targetEnvironmentId: EnvironmentId, item: WorkItemSummary) => {
    const projectTitle = projectNames.get(`${targetEnvironmentId}/${item.projectId}`);
    const prompt = [
      gt`Pick up this work item and drive it to delivery.`,
      gt`Work item: ${{ title: item.title }}`,
      gt`Work item id: ${{ workItemId: item.id }}`,
      ...(projectTitle ? [gt`Project: ${{ projectTitle }}`] : []),
    ].join("\n");
    void handOffToBot(targetEnvironmentId, `${targetEnvironmentId}:${item.id}:bot`, prompt);
  };

  const handOffIssueToBot = (
    targetEnvironmentId: EnvironmentId,
    entry: Extract<RequirementStageEntry, { readonly kind: "issue" }>["issue"],
  ) => {
    const prompt = [
      gt`Pick up this issue and drive it through delivery.`,
      gt`Issue: ${{ issue: entry.title }}`,
      gt`Tracker: ${{ provider: entry.provider }}`,
      gt`Issue id: ${{ issueId: entry.issue.displayKey ?? entry.issue.id }}`,
      gt`URL: ${{ url: entry.issue.url }}`,
    ].join("\n");
    void handOffToBot(targetEnvironmentId, `${targetEnvironmentId}:${entry.key}:bot`, prompt);
  };

  const openIssueTarget = (
    targetEnvironmentId: EnvironmentId,
    entry: Extract<RequirementStageEntry, { readonly kind: "issue" }>["issue"],
  ) => {
    if (entry.provider === "gitlab" || entry.provider === "linear") {
      navigation.navigate("Issue", {
        environmentId: targetEnvironmentId,
        projectId: entry.projectId,
        tracker: entry.provider,
        scope: entry.scope,
        host: entry.host,
        issueKey: entry.issue.id,
        ...(entry.issue.url ? { url: entry.issue.url } : {}),
      });
      return;
    }
    navigation.navigate("IssueDetail", {
      environmentId: targetEnvironmentId,
      projectId: entry.projectId,
      provider: entry.provider,
      id: entry.issue.id,
      scope: entry.scope,
      host: entry.host,
    });
  };

  const openWorkItem = (targetEnvironmentId: EnvironmentId, id: WorkItemId) => {
    setActionEnvironmentId(targetEnvironmentId);
    showItem(id);
  };

  const openListEntry = (entry: EnvironmentRequirementEntry) => {
    if (entry.kind === "local") {
      openWorkItem(entry.environmentId, entry.item.id);
      return;
    }
    openIssueTarget(entry.environmentId, entry);
  };

  const people = [
    ...new Map(
      data.issuePages
        .flatMap((page) =>
          page.groups.flatMap((group) => group.issues.flatMap((issue) => issue.assignees)),
        )
        .map((person) => [person.value, person]),
    ).values(),
  ];
  if (!people.some((person) => person.value === assignee)) {
    people.push({ value: assignee, label: assignee });
  }

  const todoComposerProjects = filterNonBotProjects(
    allProjects,
    threadShells,
    serverConfigs,
  ).filter((project) => {
    const caps = capabilitiesByEnv.get(project.environmentId);
    return (
      !isMultiRootProject(project) && caps?.workItemsSupported === true && caps.canMutate === true
    );
  });

  const showingList = !creating && !selectedId;
  const filterState: RequirementFilterState = {
    environmentId: null,
    source,
    project: effectiveProjectFilter,
    assignee,
    archived,
    queryText,
  };
  const isFiltered =
    isRequirementFilterCustomized(filterState) || labels.length > 0 || includeHistory;
  const applyFilterState = (next: RequirementFilterState) => {
    setSource(next.source);
    setProjectFilter(next.project);
    setAssignee(next.assignee);
    setArchived(next.archived);
    setQueryText(next.queryText);
  };
  const resetFilters = () => {
    setPicked({ labels: [], assignee: null });
    setIncludeHistory(false);
    setSelectedSavedViewId(null);
    applyFilterState(DEFAULT_REQUIREMENT_FILTER_STATE);
  };

  const savedViewScope: RequirementFilters = {
    environmentId: queryEnvironmentId,
    projectId,
    source,
    assignee,
    labels,
    archived: includeHistory || archived,
    query: queryText,
  };
  const activeSavedView =
    savedViews.find((candidate) => candidate.id === selectedSavedViewId) ??
    savedViews.find((candidate) => requirementViewsMatch(candidate, savedViewScope));
  if (selectedSavedViewId === null && activeSavedView) {
    setSelectedSavedViewId(activeSavedView.id);
  }
  const savedViewModified =
    activeSavedView !== undefined && !requirementViewsMatch(activeSavedView, savedViewScope);

  const persistSavedViews = async (
    transform: (
      current: ReadonlyArray<SavedRequirementView>,
    ) => ReadonlyArray<SavedRequirementView>,
  ) => {
    setSavingView(true);
    const response = await savePreferences({
      transform: (current) => ({
        requirementSavedViews: transform(current.requirementSavedViews ?? EMPTY_SAVED_VIEWS),
      }),
    });
    setSavingView(false);
    if (response._tag !== "Success") {
      Dialog.alert(gt`Could not save views`, gt`The device could not save your views. Try again.`);
      return false;
    }
    return true;
  };

  const promptSavedViewName = (existing?: SavedRequirementView) => {
    Dialog.prompt({
      title: existing ? gt`Rename view` : gt`Save current view`,
      initialValue: existing?.name ?? "",
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const error = savedViewNameError(value, savedViews, existing?.id, m);
        if (error) {
          Dialog.alert(gt`Could not save view`, error);
          return;
        }
        const id = existing?.id ?? uuidv4();
        const name = value.trim();
        void persistSavedViews((current) =>
          existing
            ? current.map((item) => (item.id === existing.id ? { ...item, name } : item))
            : [...current, { ...savedViewScope, id, name }],
        ).then((saved) => {
          if (saved) setSelectedSavedViewId(id);
        });
      },
    });
  };

  const applySavedView = (saved: SavedRequirementView) => {
    if (saved.environmentId !== null) {
      globalEnvFilter.selectSingleEnvironmentId(saved.environmentId);
    } else if (globalEnvFilter.isFiltered) {
      globalEnvFilter.clearEnvironmentFilter();
    }
    setPicked({ labels: saved.labels, assignee: null });
    setIncludeHistory(saved.archived);
    setSelectedSavedViewId(saved.id);
    applyFilterState({
      environmentId: null,
      project:
        saved.environmentId && saved.projectId
          ? { environmentId: saved.environmentId, projectId: saved.projectId }
          : null,
      source: saved.source,
      archived: saved.archived,
      assignee: saved.assignee,
      queryText: saved.query,
    });
  };

  const assigneeChoices = [
    { value: "me", label: gt`Assigned to me` },
    { value: "all", label: gt`All assignees` },
    { value: "unassigned", label: gt`Unassigned` },
    ...people.filter((person) => !["me", "all", "unassigned"].includes(person.value)),
  ];
  const sourceChoices = [
    { value: "all" as const, label: gt`All sources` },
    { value: "local" as const, label: gt`Personal todos` },
    ...(meituanEnabled ? [{ value: "meituan" as const, label: gt`MEP ONES` }] : []),
    { value: "github" as const, label: gt`GitHub Issues` },
    ...(unified
      ? ([
          { value: "gitlab", label: "GitLab" },
          { value: "linear", label: gt`Linear` },
        ] as const)
      : []),
  ];
  const selectedProject = findSelectedRequirementProject(allProjects, effectiveProjectFilter);
  const sourceActions = sourceChoices.map((option) => ({
    id: `source:${option.value}`,
    title: option.label,
    state: source === option.value ? ("on" as const) : ("off" as const),
  }));
  const projectActions = [
    {
      id: "project:",
      title: gt`All projects`,
      state: effectiveProjectFilter === null ? ("on" as const) : ("off" as const),
    },
    ...selectableProjects.map((project) => ({
      id: `project:${requirementProjectKey(project)}`,
      title: multiEnvironment
        ? `${environmentLabel(project.environmentId)} · ${project.title}`
        : project.title,
      state:
        effectiveProjectFilter?.projectId === project.id &&
        effectiveProjectFilter.environmentId === project.environmentId
          ? ("on" as const)
          : ("off" as const),
    })),
  ];
  const assigneeActions = assigneeChoices.map((person) => ({
    id: `assignee:${person.value}`,
    title: person.label,
    state: assignee === person.value ? ("on" as const) : ("off" as const),
  }));
  const applyFilterSelection = (id: string) => {
    const next = applyRequirementFilterSelection(filterState, id, allProjects);
    applyFilterState({ ...next, environmentId: null });
  };
  const hasLabelPicker = labels.length > 0 || data.scopes.some((scope) => scope.labels);
  const openLabelPicker = () =>
    navigation.navigate("IssueFilterSearch", {
      kind: "labels",
      requirements: true,
      scopes: data.scopes.filter((scope) => scope.labels),
    });

  const createAction: AppBarAction = {
    accessibilityLabel: gt`New requirement`,
    icon: "plus",
    disabled: createProjects.length === 0 || busy,
    onPress: () => setCreateSheetOpen(true),
  };

  const sourceSummary = sourceChoices.find((option) => option.value === source)?.label;
  const projectSummary = selectedProject ? selectedProject.title : gt`All projects`;
  const assigneeSummary =
    assignee === "me"
      ? t("Me")
      : assigneeChoices.find((person) => person.value === assignee)?.label;

  const filterSubmenus = appBarMenuItemsFromActions(
    [
      {
        id: "source",
        title: gt`Source`,
        subtitle: sourceSummary,
        image: "globe",
        subactions: sourceActions,
      },
      {
        id: "project",
        title: gt`Project`,
        subtitle: projectSummary,
        image: "folder",
        subactions: projectActions,
      },
      ...(source !== "local"
        ? [
            {
              id: "assignee",
              title: gt`Assignee`,
              subtitle: assigneeSummary,
              image: "person.crop.circle",
              subactions: assigneeActions,
            },
          ]
        : []),
    ],
    applyFilterSelection,
  );

  const savedViewsMenuItem: AppBarMenuItem = {
    id: "saved-views",
    title: gt`Saved views`,
    subtitle: activeSavedView?.name,
    icon: "star",
    items: [
      ...savedViews.map((saved): AppBarMenuItem => ({
        id: `saved:${saved.id}`,
        title: saved.name,
        selected: activeSavedView?.id === saved.id && !savedViewModified,
        disabled: !savedViewsReady || savingView,
        onPress: () => applySavedView(saved),
      })),
      {
        id: "saved-save",
        title: gt`Save current view…`,
        disabled: !savedViewsReady || savingView,
        onPress: () => promptSavedViewName(),
      },
      ...(activeSavedView
        ? [
            ...(savedViewModified
              ? [
                  {
                    id: "saved-update",
                    title: gt`Update saved view`,
                    disabled: !savedViewsReady || savingView,
                    onPress: () => {
                      void persistSavedViews((current) =>
                        current.map((item) =>
                          item.id === activeSavedView.id ? { ...item, ...savedViewScope } : item,
                        ),
                      );
                    },
                  } satisfies AppBarMenuItem,
                ]
              : []),
            {
              id: "saved-rename",
              title: gt`Rename view…`,
              disabled: !savedViewsReady || savingView,
              onPress: () => promptSavedViewName(activeSavedView),
            } satisfies AppBarMenuItem,
            {
              id: "saved-delete",
              title: gt`Delete view`,
              destructive: true,
              disabled: !savedViewsReady || savingView,
              onPress: () => {
                void persistSavedViews((current) =>
                  current.filter((item) => item.id !== activeSavedView.id),
                ).then((saved) => {
                  if (saved) setSelectedSavedViewId(null);
                });
              },
            } satisfies AppBarMenuItem,
          ]
        : []),
    ],
  };

  const historyTitle =
    !includeHistory && stageData.hiddenHistoryCount > 0
      ? gt`Include older (${{ count: stageData.hiddenHistoryCount }})`
      : gt`Include older & archived`;

  const headerFilterMenu: AppBarMenu = {
    title: gt`Filter & view`,
    icon: isFiltered
      ? "line.3.horizontal.decrease.circle.fill"
      : "line.3.horizontal.decrease.circle",
    items: [
      {
        id: "filter-scope",
        inline: true,
        items: [
          ...filterSubmenus,
          ...(hasLabelPicker
            ? [
                {
                  id: "labels",
                  title: gt`Labels`,
                  icon: "tag",
                  subtitle: labels.length > 0 ? labels.join(", ") : undefined,
                  selected: labels.length > 0,
                  onPress: openLabelPicker,
                } satisfies AppBarMenuItem,
              ]
            : []),
        ],
      },
      {
        id: "filter-view",
        inline: true,
        items: [
          savedViewsMenuItem,
          {
            id: "include-history",
            title: historyTitle,
            icon: "archivebox",
            selected: includeHistory || archived,
            onPress: () => {
              const next = !(includeHistory || archived);
              setIncludeHistory(next);
              if (!next) setArchived(false);
            },
          },
          {
            id: "switch-view",
            title: view === "board" ? gt`Switch to list view` : gt`Switch to board view`,
            icon: view === "board" ? "list.number" : "square.grid.2x2",
            onPress: () => setView((current) => (current === "board" ? "list" : "board")),
          },
        ],
      },
      {
        id: "filter-tools",
        inline: true,
        items: [
          {
            id: "refresh",
            title: gt`Refresh`,
            icon: "arrow.clockwise",
            disabled: data.isPending,
            onPress: refresh,
          },
          {
            id: "settings",
            title: gt`Requirement settings`,
            icon: "gearshape",
            onPress: () =>
              navigation.navigate(
                "SettingsRequirements",
                queryEnvironmentId ? { environmentId: queryEnvironmentId } : undefined,
              ),
          },
        ],
      },
      {
        id: "reset",
        title: gt`Reset filters`,
        icon: "arrow.uturn.backward",
        disabled: !isFiltered,
        onPress: resetFilters,
      },
    ],
  };

  const stageLabels: Readonly<Record<RequirementBoardStage, string>> = {
    todo: gt({ context: "board stage" })`Todo`,
    pending: gt({ context: "pending requirements column" })`Pending`,
    delivery: gt({ context: "board stage" })`Delivery`,
    closed: gt({ context: "board stage" })`Closed`,
  };

  const stageEmptyTitles: Readonly<Record<RequirementBoardStage, string>> = {
    todo: gt`No personal todos`,
    pending: gt`No pending requirements`,
    delivery: gt`No active deliveries`,
    closed: gt`No closed items`,
  };

  const stageEmptyDetails: Readonly<Record<RequirementBoardStage, string>> = {
    todo: gt`Capture quick tasks above or create one from the header.`,
    pending: gt`Unstarted issues and deferred deliveries appear here.`,
    delivery: gt`Tracked deliveries in progress appear here.`,
    closed: gt`Completed deliveries, finished todos, and closed issues appear here.`,
  };

  const activeStageEntries = stageData.columns[activeStage];

  const renderVerificationBadge = (item: WorkItemSummary, targetEnvironmentId: EnvironmentId) => {
    if (!item.verification || capabilitiesByEnv.get(targetEnvironmentId)?.verifiedRuns !== true)
      return null;
    const vBadge = verificationBadge(item.verification);
    return (
      <View className={`rounded-md px-1.5 py-0.5 ${VERIFICATION_PILL_SURFACE[vBadge.variant]}`}>
        <Text className={`text-[11px] font-t3-medium ${VERIFICATION_PILL_TEXT[vBadge.variant]}`}>
          {m(vBadge.label)}
        </Text>
      </View>
    );
  };
  const renderFooterMetadata = (
    targetEnvironmentId: EnvironmentId,
    itemProjectId: ProjectId,
    updatedAt: string,
  ) => {
    const projectTitle =
      projectNames.get(`${targetEnvironmentId}/${itemProjectId}`) ?? itemProjectId;
    const age = relativeTime(updatedAt, nowMs, m);
    return multiEnvironment
      ? `${projectTitle} · ${age} · ${environmentLabel(targetEnvironmentId)}`
      : `${projectTitle} · ${age}`;
  };

  const renderInlineAction = (action: {
    readonly key: string;
    readonly label: string;
    readonly icon?: "robot" | "checkmark.circle" | "arrow.right" | "arrow.uturn.backward";
    readonly emphasized?: boolean;
    readonly busy?: boolean;
    readonly disabled?: boolean;
    readonly onPress: () => void;
  }) => (
    <Pressable
      key={action.key}
      accessibilityRole="button"
      accessibilityLabel={action.label}
      disabled={action.disabled || action.busy}
      onPress={action.onPress}
      className={cn(
        "min-h-[44px] min-w-[44px] justify-center active:opacity-75 android:min-h-[48px] android:min-w-[48px]",
        (action.disabled || action.busy) && "opacity-50",
      )}
    >
      <View
        className={cn(
          "min-h-8 flex-row items-center gap-1 rounded-lg border px-2.5 py-1",
          action.emphasized
            ? "border-foreground bg-foreground"
            : "border-border-subtle bg-subtle/60",
        )}
      >
        {action.busy ? (
          <AppActivityIndicator
            size="small"
            colorClassName={action.emphasized ? "accent-screen" : "accent-foreground-muted"}
          />
        ) : action.icon ? (
          <SymbolView
            name={action.icon}
            size={12}
            tintColorClassName={action.emphasized ? "accent-screen" : "accent-foreground-muted"}
            type="monochrome"
          />
        ) : null}
        <Text
          numberOfLines={1}
          className={cn(
            "text-xs font-t3-medium",
            action.emphasized ? "text-screen" : "text-foreground",
          )}
        >
          {action.label}
        </Text>
      </View>
    </Pressable>
  );

  const renderStageRow = (entry: RequirementStageEntry) => {
    const caps = capabilitiesByEnv.get(entry.environmentId);

    if (entry.kind === "task") {
      const { item } = entry;
      const displayStatus = botLedgerItemDisplayStatus(item);
      const closed = activeStage === "closed" || item.archived || displayStatus === "done";
      const blockedByVerification = workItemBlockedByVerification(item);
      const canComplete =
        !closed &&
        caps?.canCompleteTodo === true &&
        caps.ledgerActions &&
        item.executionCount === 0 &&
        item.status !== "in_review" &&
        !blockedByVerification &&
        !item.issue &&
        !item.deliverySummary;
      const canRestore =
        closed &&
        caps?.canMutate === true &&
        (item.archived || (!item.issue && !item.deliverySummary));
      const statusLabel =
        displayStatus === "done"
          ? gt({ context: "completed column" })`Done`
          : displayStatus === "archived"
            ? gt`Archived`
            : displayStatus === "in_progress"
              ? gt`In progress`
              : displayStatus === "in_review"
                ? gt`In review`
                : gt`Personal todo`;
      const completeKey = `${entry.key}:complete`;
      const reopenKey = `${entry.key}:reopen`;
      const botKey = `${entry.environmentId}:${item.id}:bot`;

      return (
        <View key={entry.key} className="gap-2 border-b border-border-subtle py-3.5">
          <Pressable
            accessibilityRole="button"
            onPress={() => openWorkItem(entry.environmentId, item.id)}
            className="min-h-[44px] justify-center gap-1.5 active:opacity-75 android:min-h-[48px]"
          >
            <View className="flex-row items-start gap-2">
              <Text
                numberOfLines={3}
                className={cn(
                  "min-w-0 flex-1 text-[15px] leading-5 font-t3-medium",
                  closed ? "text-foreground-muted" : "text-foreground",
                )}
              >
                {item.title}
              </Text>
              {item.priority === "P0" || item.priority === "P1" ? (
                <Text className="shrink-0 text-xs font-t3-semibold text-warning-foreground">
                  {item.priority}
                </Text>
              ) : null}
            </View>

            {!item.issue && item.description.trim().length > 0 ? (
              <Text numberOfLines={2} className="text-xs leading-4 text-foreground-muted">
                {item.description.trim()}
              </Text>
            ) : null}

            <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
              <View className="rounded-md bg-subtle px-1.5 py-0.5">
                <Text className="text-[11px] font-t3-medium text-foreground-muted">
                  {item.issue
                    ? `${requirementTrackerLabel[item.issue.provider]} #${item.issue.id}`
                    : statusLabel}
                </Text>
              </View>
              {item.deliverySummary ? (
                <View className="rounded-md bg-subtle px-1.5 py-0.5">
                  <Text className="text-[11px] font-t3-medium text-foreground-muted">
                    {statusLabel}
                  </Text>
                </View>
              ) : null}
              {renderVerificationBadge(item, entry.environmentId)}
              {(item.imageCount ?? 0) > 0 ? (
                <View className="flex-row items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5">
                  <SymbolView
                    name="photo"
                    size={11}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-[11px] font-t3-medium text-foreground-muted tabular-nums">
                    {item.imageCount}
                  </Text>
                </View>
              ) : null}
              {item.activeExecutionCount > 0 ? (
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {gt`${{ count: item.activeExecutionCount }} active`}
                </Text>
              ) : null}
            </View>
          </Pressable>

          <View className="flex-row items-center justify-between gap-2 pt-0.5">
            <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
              {renderFooterMetadata(entry.environmentId, item.projectId, item.updatedAt)}
            </Text>
            <View className="shrink-0 flex-row items-center gap-1.5">
              {canComplete
                ? renderInlineAction({
                    key: completeKey,
                    label: gt`Done`,
                    icon: "checkmark.circle",
                    busy: rowBusyKey === completeKey,
                    disabled: rowBusyKey !== null,
                    onPress: () =>
                      void runRowAction(
                        completeKey,
                        entry.environmentId,
                        {
                          type: "complete_todo",
                          commandId: CommandId.make(uuidv4()),
                          id: item.id,
                          expectedVersion: item.version,
                        },
                        gt`Could not complete todo`,
                      ),
                  })
                : null}
              {!closed && caps?.botEnabled
                ? renderInlineAction({
                    key: botKey,
                    label: gt`Hand to ${{ name: caps.botName }}`,
                    icon: "robot",
                    busy: rowBusyKey === botKey,
                    disabled: rowBusyKey !== null || blockedByVerification,
                    onPress: () => handOffWorkItemToBot(entry.environmentId, item),
                  })
                : null}
              {canRestore
                ? renderInlineAction({
                    key: reopenKey,
                    label: gt`Reopen`,
                    icon: "arrow.uturn.backward",
                    busy: rowBusyKey === reopenKey,
                    disabled: rowBusyKey !== null,
                    onPress: () =>
                      void runRowAction(
                        reopenKey,
                        entry.environmentId,
                        item.archived
                          ? {
                              type: "archive",
                              commandId: CommandId.make(uuidv4()),
                              id: item.id,
                              expectedVersion: item.version,
                              archived: false,
                            }
                          : {
                              type: "reopen",
                              commandId: CommandId.make(uuidv4()),
                              id: item.id,
                              expectedVersion: item.version,
                            },
                        gt`Could not reopen todo`,
                      ),
                  })
                : null}
            </View>
          </View>
        </View>
      );
    }

    if (entry.kind === "delivery") {
      const { item, track } = entry.delivery;
      const summary = item.deliverySummary;
      const issue = item.issue;
      if (!summary || !issue) return null;
      const blockedByVerification = workItemBlockedByVerification(item);
      const isPending = activeStage === "pending";
      const progress = deliveryProgressFraction(issue.provider, summary);
      const isException = summary.progress === "delivery_exception" || summary.error !== null;
      const needsAttention =
        summary.progress === "needs_confirmation" || summary.progress === "awaiting_plan";
      const stageBadgeLabel =
        summary.synced && summary.progress === "delivery_complete"
          ? gt`Completed`
          : m(DELIVERY_STAGE_MESSAGES[summary.progress]);
      const sha = shortCommitSha(summary.verifiedCommitSha);
      const releaseNote =
        summary.releaseSkipped === true
          ? gt`Release skipped`
          : summary.releaseVerificationSource === "superseded_mcm" &&
              summary.supersededByPlanIds?.[0] !== undefined
            ? gt`Via MCM #${{ id: summary.supersededByPlanIds[0] }}`
            : summary.releaseVerificationSource === "superseded_mcm" ||
                summary.releaseVerificationSource === "plus_live_commit"
              ? sha !== null
                ? gt`Verified live (${{ sha }})`
                : gt`Verified live`
              : null;
      const moveKey = `${entry.key}:move`;
      const confirmKey = `${entry.key}:confirm`;
      const botKey = `${entry.environmentId}:${item.id}:bot`;

      return (
        <View key={entry.key} className="gap-2 border-b border-border-subtle py-3.5">
          <Pressable
            accessibilityRole="button"
            onPress={() => openWorkItem(entry.environmentId, item.id)}
            className="gap-2 active:opacity-75"
          >
            <View className="flex-row items-start justify-between gap-2">
              <Text
                numberOfLines={3}
                className="min-w-0 flex-1 text-[15px] leading-5 font-t3-medium text-foreground"
              >
                {item.title}
              </Text>
              <View
                className={cn(
                  "shrink-0 rounded-md px-1.5 py-0.5",
                  isException ? "bg-danger/15" : needsAttention ? "bg-warning/15" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "text-[11px] font-t3-medium",
                    isException
                      ? "text-danger-foreground"
                      : needsAttention
                        ? "text-warning-foreground"
                        : "text-foreground-muted",
                  )}
                >
                  {stageBadgeLabel}
                </Text>
              </View>
            </View>

            <View className="flex-row flex-wrap items-center gap-2">
              <Text className="font-mono text-xs text-foreground-muted">
                {requirementTrackerLabel[issue.provider]} #{issue.id}
              </Text>
              {renderVerificationBadge(item, entry.environmentId)}
              {summary.requiredPullRequests > 0 ? (
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {gt`PR ${{ merged: summary.mergedPullRequests }}/${{ total: summary.requiredPullRequests }}`}
                </Text>
              ) : null}
              {track === "meituan" && summary.requiredPullRequests > 0 ? (
                <Text className="text-xs text-foreground-muted tabular-nums">
                  {summary.changedServices === 0
                    ? gt`PR-only`
                    : gt`Services ${{ released: summary.releasedServices }}/${{ total: summary.changedServices }}`}
                </Text>
              ) : null}
              {(item.imageCount ?? 0) > 0 ? (
                <View className="flex-row items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5">
                  <SymbolView
                    name="photo"
                    size={11}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-[11px] font-t3-medium text-foreground-muted tabular-nums">
                    {item.imageCount}
                  </Text>
                </View>
              ) : null}
              {releaseNote ? (
                <Text className="text-xs text-foreground-muted">{releaseNote}</Text>
              ) : null}
              {summary.error ? (
                <Text className="text-xs text-danger-foreground">{gt`Needs refresh`}</Text>
              ) : null}
            </View>

            {!isPending ? (
              <View className="h-[3px] w-full overflow-hidden rounded-full bg-foreground/10">
                <View
                  className={cn(
                    "h-full rounded-full",
                    isException ? "bg-danger-foreground" : "bg-foreground/75",
                  )}
                  style={{ width: `${Math.round(progress * 100)}%` }}
                />
              </View>
            ) : null}
          </Pressable>

          <View className="flex-row items-center justify-between gap-2 pt-0.5">
            <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
              {renderFooterMetadata(entry.environmentId, item.projectId, item.updatedAt)}
            </Text>
            <View className="shrink-0 flex-row items-center gap-1.5">
              {isPending && caps?.canMutate
                ? renderInlineAction({
                    key: moveKey,
                    label: gt`Start delivery`,
                    icon: "arrow.right",
                    busy: rowBusyKey === moveKey,
                    disabled: rowBusyKey !== null || blockedByVerification,
                    onPress: () =>
                      void runRowAction(
                        moveKey,
                        entry.environmentId,
                        {
                          type: "move",
                          commandId: CommandId.make(uuidv4()),
                          id: item.id,
                          expectedVersion: item.version,
                          status: "in_progress",
                        },
                        gt`Could not start delivery`,
                      ),
                  })
                : null}
              {!isPending &&
              summary.progress === "needs_confirmation" &&
              summary.requiredPullRequests > 0 &&
              caps?.canConfirmScope
                ? renderInlineAction({
                    key: confirmKey,
                    label: gt`Confirm scope`,
                    icon: "checkmark.circle",
                    emphasized: true,
                    busy: rowBusyKey === confirmKey,
                    disabled: rowBusyKey !== null,
                    onPress: () =>
                      void runRowAction(
                        confirmKey,
                        entry.environmentId,
                        {
                          type: "confirm_scope",
                          commandId: CommandId.make(uuidv4()),
                          id: item.id,
                          expectedVersion: item.version,
                          scopeRevision: summary.revision,
                        },
                        gt`Could not confirm scope`,
                      ),
                  })
                : null}
              {caps?.botEnabled
                ? renderInlineAction({
                    key: botKey,
                    label: gt`Hand to ${{ name: caps.botName }}`,
                    icon: "robot",
                    busy: rowBusyKey === botKey,
                    disabled: rowBusyKey !== null || blockedByVerification,
                    onPress: () => handOffWorkItemToBot(entry.environmentId, item),
                  })
                : null}
            </View>
          </View>
        </View>
      );
    }

    const { issue } = entry;
    const isClosed = activeStage === "closed";
    const parsedRef = parseBranchIssueUrl(issue.issue.url);
    const canStart =
      !isClosed &&
      caps?.canStartDelivery === true &&
      caps.ledgerActions &&
      parsedRef !== null &&
      parsedRef.provider === issue.provider;
    const displayId = issue.issue.displayKey ?? issue.issue.id;
    const formattedId = /^\d+$/.test(displayId) ? `#${displayId}` : displayId;
    const startKey = `${entry.key}:start`;
    const botKey = `${entry.environmentId}:${issue.key}:bot`;

    return (
      <View key={entry.key} className="gap-2 border-b border-border-subtle py-3.5">
        <Pressable
          accessibilityRole="button"
          onPress={() => openIssueTarget(entry.environmentId, issue)}
          className="gap-1.5 active:opacity-75"
        >
          <View className="flex-row items-start gap-2">
            <Text
              numberOfLines={3}
              className={cn(
                "min-w-0 flex-1 text-[15px] leading-5 font-t3-medium",
                isClosed ? "text-foreground-muted" : "text-foreground",
              )}
            >
              {issue.title}
            </Text>
            {issue.priority ? (
              <Text
                className={cn(
                  "shrink-0 text-xs",
                  issue.priority === "P0" || issue.priority === "P1"
                    ? "font-t3-semibold text-warning-foreground"
                    : "text-foreground-muted",
                )}
              >
                {issue.priority}
              </Text>
            ) : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-2">
            <View className="rounded-md bg-subtle px-1.5 py-0.5">
              <Text className="font-mono text-[11px] font-t3-medium text-foreground-muted">
                {requirementTrackerLabel[issue.provider]} {formattedId}
              </Text>
            </View>
            {issue.state ? (
              <Text className="text-xs text-foreground-muted">{issue.state}</Text>
            ) : null}
            {issue.issue.assignees.length > 0 ? (
              <Text numberOfLines={1} className="text-xs text-foreground-muted">
                {issue.issue.assignees.map((person) => person.label).join(", ")}
              </Text>
            ) : null}
          </View>
        </Pressable>

        <View className="flex-row items-center justify-between gap-2 pt-0.5">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
            {renderFooterMetadata(entry.environmentId, issue.projectId, issue.updatedAt)}
          </Text>
          <View className="shrink-0 flex-row items-center gap-1.5">
            {canStart && parsedRef
              ? renderInlineAction({
                  key: startKey,
                  label: gt`Start delivery`,
                  icon: "arrow.right",
                  busy: rowBusyKey === startKey,
                  disabled: rowBusyKey !== null,
                  onPress: () =>
                    void runRowAction(
                      startKey,
                      entry.environmentId,
                      {
                        type: "start_delivery",
                        commandId: CommandId.make(uuidv4()),
                        projectId: issue.projectId,
                        issue: parsedRef,
                        title: issue.title.slice(0, 300),
                      },
                      gt`Could not start delivery`,
                    ),
                })
              : null}
            {!isClosed && caps?.botEnabled
              ? renderInlineAction({
                  key: botKey,
                  label: gt`Hand to ${{ name: caps.botName }}`,
                  icon: "robot",
                  busy: rowBusyKey === botKey,
                  disabled: rowBusyKey !== null,
                  onPress: () => handOffIssueToBot(entry.environmentId, issue),
                })
              : null}
          </View>
        </View>
      </View>
    );
  };

  const renderGroupedListRow = (entry: EnvironmentRequirementEntry) => {
    const projectTitle =
      projectNames.get(`${entry.environmentId}/${entry.projectId}`) ?? entry.projectId;
    const age = relativeTime(entry.updatedAt, nowMs, m);
    const summary = entry.summary;
    const progress =
      summary && entry.kind === "local" && entry.item.issue
        ? deliveryProgressFraction(entry.item.issue.provider, summary)
        : summary &&
            entry.kind === "issue" &&
            (entry.provider === "github" || entry.provider === "meituan")
          ? deliveryProgressFraction(entry.provider, summary)
          : null;

    return (
      <Pressable
        key={entry.key}
        accessibilityRole="button"
        onPress={() => openListEntry(entry)}
        className="gap-1.5 border-b border-border-subtle py-3 active:opacity-75"
      >
        <View className="flex-row items-start gap-2">
          <Text numberOfLines={2} className="min-w-0 flex-1 text-[15px] leading-5 font-t3-medium">
            {entry.title}
          </Text>
          {entry.priority ? (
            <Text
              className={
                entry.priority === "P0" || entry.priority === "P1"
                  ? "shrink-0 text-xs font-t3-semibold text-warning-foreground"
                  : "shrink-0 text-xs text-foreground-muted"
              }
            >
              {entry.priority}
            </Text>
          ) : null}
        </View>
        <View className="flex-row flex-wrap items-center gap-2">
          <View className="rounded-md bg-subtle px-1.5 py-0.5">
            <Text className="text-[11px] font-t3-medium text-foreground-muted">
              {entry.kind === "local"
                ? gt`Personal todo`
                : `${requirementTrackerLabel[entry.provider]} ${entry.provider === "linear" ? "" : "#"}${entry.issue.id}`}
            </Text>
          </View>
          {entry.kind === "local" ? renderVerificationBadge(entry.item, entry.environmentId) : null}
          {entry.kind === "local" && (entry.item.imageCount ?? 0) > 0 ? (
            <View className="flex-row items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5">
              <SymbolView
                name="photo"
                size={11}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
              <Text className="text-[11px] font-t3-medium text-foreground-muted tabular-nums">
                {entry.item.imageCount}
              </Text>
            </View>
          ) : null}
          {summary && summary.requiredPullRequests > 0 ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {gt`PR ${{ merged: summary.mergedPullRequests }}/${{ total: summary.requiredPullRequests }}`}
            </Text>
          ) : null}
          <Text
            className={
              entry.group === "attention"
                ? "text-xs text-danger-foreground"
                : "text-xs text-foreground-muted"
            }
          >
            {summary
              ? summary.synced && summary.progress === "delivery_complete"
                ? gt`Completed`
                : m(DELIVERY_STAGE_MESSAGES[summary.progress])
              : entry.kind === "local"
                ? t(entry.state)
                : entry.state}
          </Text>
        </View>
        {progress !== null ? (
          <View className="h-[3px] w-full overflow-hidden rounded-full bg-foreground/10">
            <View
              className={cn(
                "h-full rounded-full",
                summary?.progress === "delivery_exception" || summary?.error !== null
                  ? "bg-danger-foreground"
                  : "bg-foreground/75",
              )}
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          </View>
        ) : null}
        <Text numberOfLines={1} className="text-xs text-foreground-muted">
          {multiEnvironment
            ? `${projectTitle} · ${age} · ${environmentLabel(entry.environmentId)}`
            : `${projectTitle} · ${age}`}
        </Text>
      </Pressable>
    );
  };

  const renderGroup = (group: ReturnType<typeof requirementGroups>[number]) => {
    const rows = entries.filter((entry) => entry.group === group.key);
    if (!rows.length) return null;
    return (
      <View key={group.key}>
        <Disclosure
          title={group.label}
          count={rows.length}
          open={!collapsed.includes(group.key)}
          onToggle={() => toggle(group.key)}
        >
          {rows.map(renderGroupedListRow)}
        </Disclosure>
      </View>
    );
  };

  const bottomPadding =
    Platform.OS === "ios"
      ? Math.max(insets.bottom, 18) + 18
      : Math.max(
          Math.max(insets.bottom, 18) + 18,
          workspace ? (workspaceTabs?.bottomClearance ?? 0) + 16 : 0,
        );

  const showIosEnvPill =
    Platform.OS === "ios" && (knownEnvironmentIds.length > 1 || globalEnvFilter.isFiltered);
  const showTodoComposer =
    view === "board" &&
    activeStage === "todo" &&
    query.length === 0 &&
    (source === "all" || source === "local") &&
    todoComposerProjects.length > 0;

  const activeFilterParts = [
    ...(activeSavedView ? [activeSavedView.name] : []),
    ...(selectedProject ? [selectedProject.title] : []),
    ...(source !== "all"
      ? [sourceChoices.find((option) => option.value === source)?.label ?? source]
      : []),
    ...(source !== "local" && assignee !== "me"
      ? [assigneeChoices.find((option) => option.value === assignee)?.label ?? assignee]
      : []),
    ...(labels.length > 0 ? [labels.join(", ")] : []),
    ...(includeHistory || archived ? [gt`History`] : []),
  ];

  const defaultTodoProjectKey =
    effectiveProjectFilter !== null
      ? `${effectiveProjectFilter.environmentId}/${effectiveProjectFilter.projectId}`
      : undefined;

  return (
    <SettingsScreen
      workspaceRoot={workspace}
      title={creating ? gt`New task` : selectedId ? gt`Task details` : gt`Board`}
      titleContent={
        showingList ? (
          <View className="flex-row items-center gap-2">
            <Text
              textRole="title"
              numberOfLines={1}
              className="shrink font-t3-semibold text-foreground"
            >
              {gt`Board`}
            </Text>
            <GlobalEnvironmentPill
              compact
              onManageEnvironments={() => navigation.navigate("SettingsEnvironments")}
            />
          </View>
        ) : undefined
      }
      actions={showingList ? [createAction] : undefined}
      menus={showingList ? [headerFilterMenu] : undefined}
      search={
        showingList
          ? {
              value: queryText,
              onChangeText: setQueryText,
              placeholder: gt`Search requirements & todos`,
            }
          : undefined
      }
    >
      {headerOnly ? null : (
        <ScreenScrollView
          ref={scrollRef}
          key={creating ? "create" : (selectedId ?? "list")}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName={showingList ? "gap-3 px-4 pt-3" : "gap-4 px-5 pt-4"}
          contentContainerStyle={{ paddingBottom: bottomPadding }}
          scrollEventThrottle={100}
          onContentSizeChange={() => {
            if (showingList && pendingRestoreOffset.current !== null) {
              const targetOffset = pendingRestoreOffset.current;
              pendingRestoreOffset.current = null;
              scrollRef.current?.scrollTo({ y: targetOffset, animated: false });
            }
          }}
          onScroll={(event) => {
            if (!creating && !selectedId) listOffset.current = event.nativeEvent.contentOffset.y;
          }}
          refreshControl={
            showingList ? (
              <RefreshControl
                refreshing={
                  data.isPending &&
                  (view === "board" ? activeStageEntries.length > 0 : entries.length > 0)
                }
                onRefresh={refresh}
              />
            ) : undefined
          }
        >
          {creating ? (
            <TaskEditor
              environmentId={environmentId}
              projectId={creating.projectId}
              source={creating.source}
              initialDescription={creating.description}
              item={null}
              disabled={!canOperate || busy}
              run={run}
              onCancel={back}
              onSaved={(item) => {
                setCreating(null);
                showItem(item.id);
              }}
            />
          ) : selectedId ? (
            detail.data?.item ? (
              <TaskDetail
                key={`${environmentId}/${selectedId}`}
                item={detail.data.item}
                environmentId={environmentId}
                deliverySummary={detail.data.items[0]?.deliverySummary}
                disabled={!canOperate || busy || Boolean(detail.error)}
                busy={busy}
                run={run}
                refresh={detail.refresh}
                onBack={back}
              />
            ) : (
              <View className="gap-3">
                <Button label={gt`Back`} onPress={back} />
                <Text className={detail.error ? "text-danger" : "text-foreground-muted"}>
                  {detail.error ?? (detail.isPending ? gt`Loading…` : gt`Task not found.`)}
                </Text>
              </View>
            )
          ) : (
            <>
              {showIosEnvPill ? (
                <View className="flex-row items-center">
                  <GlobalEnvironmentPill
                    compact
                    onManageEnvironments={() => navigation.navigate("SettingsEnvironments")}
                  />
                </View>
              ) : null}

              {view === "board" ? (
                <View className="flex-row gap-1.5">
                  {REQUIREMENT_BOARD_STAGES.map((stage) => {
                    const selected = activeStage === stage;
                    const count = stageData.columns[stage].length;
                    const label = stageLabels[stage];
                    return (
                      <Pressable
                        key={stage}
                        accessibilityRole="tab"
                        accessibilityState={{ selected }}
                        accessibilityLabel={gt`${{ stage: label }} (${{ count }})`}
                        onPress={() => setActiveStage(stage)}
                        className="min-h-[44px] min-w-0 flex-1 justify-center active:opacity-75 android:min-h-[48px]"
                      >
                        <View
                          className={cn(
                            "h-9 flex-row items-center justify-center gap-1 rounded-lg px-1.5",
                            selected ? "bg-foreground" : "bg-subtle",
                          )}
                        >
                          <Text
                            numberOfLines={1}
                            className={cn(
                              "shrink text-xs",
                              selected
                                ? "font-t3-semibold text-screen"
                                : "font-t3-medium text-foreground-muted",
                            )}
                          >
                            {label}
                          </Text>
                          {count > 0 || selected ? (
                            <Text
                              numberOfLines={1}
                              className={cn(
                                "text-[11px] tabular-nums",
                                selected
                                  ? "font-t3-semibold text-screen/80"
                                  : "text-foreground-muted/80",
                              )}
                            >
                              {count}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {activeFilterParts.length > 0 ? (
                <View className="flex-row items-center justify-between gap-2 px-1">
                  <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
                    {activeFilterParts.join(" · ")}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Reset filters`}
                    hitSlop={6}
                    onPress={resetFilters}
                    className="rounded-lg px-2 py-1 active:bg-subtle"
                  >
                    <Text className="text-xs font-t3-medium text-foreground">{gt`Reset`}</Text>
                  </Pressable>
                </View>
              ) : null}

              {errors.length ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`View loading errors`}
                  onPress={() =>
                    Dialog.alert(gt`Some requirements could not be loaded`, errors.join("\n\n"))
                  }
                  className="flex-row items-center gap-2.5 rounded-xl bg-subtle/80 px-3 py-2.5 active:opacity-70"
                >
                  <SymbolView
                    name="exclamationmark.triangle"
                    size={15}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
                    {errors.length === 1
                      ? errors[0]
                      : gt`Some requirements could not be loaded (${{ count: errors.length }})`}
                  </Text>
                  <SymbolView
                    name="chevron.right"
                    size={11}
                    tintColorClassName="accent-icon-muted"
                  />
                </Pressable>
              ) : null}

              {reconnecting ? (
                <View className="items-center py-12">
                  <AppActivityIndicator colorClassName="accent-icon" />
                </View>
              ) : visibleEnvironments.length === 0 ? (
                <EmptyState
                  variant="plain"
                  icon="server.rack"
                  title={
                    allHiddenByFilter || onlineEnvironments.length > 0
                      ? gt`All environments hidden`
                      : gt`No connected environments`
                  }
                  detail={
                    allHiddenByFilter || onlineEnvironments.length > 0
                      ? gt`Select an environment from the header filter to view items.`
                      : gt`Reconnect an environment to load your board.`
                  }
                  actionLabel={
                    (allHiddenByFilter || onlineEnvironments.length > 0) &&
                    globalEnvFilter.isFiltered
                      ? gt`Show all environments`
                      : undefined
                  }
                  onAction={
                    (allHiddenByFilter || onlineEnvironments.length > 0) &&
                    globalEnvFilter.isFiltered
                      ? globalEnvFilter.clearEnvironmentFilter
                      : undefined
                  }
                />
              ) : view === "board" ? (
                <>
                  {showTodoComposer ? (
                    <RequirementTodoQuickComposer
                      projects={todoComposerProjects}
                      defaultProjectKey={defaultTodoProjectKey}
                      environmentLabel={environmentLabel}
                      multiEnvironment={multiEnvironment}
                      onCreated={refresh}
                    />
                  ) : null}

                  {data.isPending && activeStageEntries.length === 0 ? (
                    <View className="items-center py-12">
                      <AppActivityIndicator colorClassName="accent-icon" />
                    </View>
                  ) : activeStageEntries.length === 0 && errors.length > 0 ? (
                    <EmptyState
                      variant="plain"
                      icon="exclamationmark.triangle"
                      title={gt`Some requirements could not be loaded`}
                      detail={errors[0] ?? ""}
                      actionLabel={gt`Retry`}
                      onAction={refresh}
                    />
                  ) : activeStageEntries.length === 0 ? (
                    <EmptyState
                      variant="plain"
                      icon="list.clipboard"
                      title={stageEmptyTitles[activeStage]}
                      detail={stageEmptyDetails[activeStage]}
                    />
                  ) : (
                    <View>{activeStageEntries.map(renderStageRow)}</View>
                  )}

                  {data.isPending && activeStageEntries.length > 0 ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      className="text-xs text-foreground-muted"
                    >
                      {gt`Updating`}
                    </Text>
                  ) : null}
                </>
              ) : (
                <>
                  {data.isPending && !entries.length ? (
                    <View className="items-center py-12">
                      <AppActivityIndicator colorClassName="accent-icon" />
                    </View>
                  ) : !entries.length && errors.length ? (
                    <EmptyState
                      variant="plain"
                      icon="exclamationmark.triangle"
                      title={gt`Some requirements could not be loaded`}
                      detail={errors[0] ?? ""}
                      actionLabel={gt`Retry`}
                      onAction={refresh}
                    />
                  ) : !entries.length ? (
                    <EmptyState
                      variant="plain"
                      icon="list.clipboard"
                      title={gt`No matching work items`}
                      detail={gt`Create an item or adjust your filters.`}
                    />
                  ) : null}
                  {data.isPending && entries.length ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      className="text-xs text-foreground-muted"
                    >
                      {gt`Updating`}
                    </Text>
                  ) : null}
                  {requirementGroups(t).map(renderGroup)}
                </>
              )}

              {data.hasMore ? (
                <Button
                  label={gt`Load more`}
                  disabled={data.isPending}
                  onPress={() => setPagination({ key: filterKey, pages: data.nextPagination })}
                />
              ) : null}
            </>
          )}
        </ScreenScrollView>
      )}
      {createSheetOpen ? (
        <RequirementCreateSheet
          projects={createProjects}
          environmentLabel={environmentLabel}
          defaultProject={
            (selectedProject && !isMultiRootProject(selectedProject)
              ? selectedProject
              : undefined) ??
            createProjects.find((project) => project.environmentId === environmentId) ??
            createProjects[0]
          }
          defaultSource={source === "all" ? "local" : source}
          busy={busy}
          run={runOnEnvironment}
          onClose={() => setCreateSheetOpen(false)}
          onCreatedLocal={(createdEnvId, item) => {
            setCreateSheetOpen(false);
            setActionEnvironmentId(createdEnvId);
            showItem(item.id);
          }}
          onTrackerCreated={(scope, createdIssue, targetEnvId) => {
            setCreateSheetOpen(false);
            navigation.navigate("Issue", {
              environmentId: targetEnvId,
              projectId: scope.projectId,
              scope: scope.scope,
              tracker: scope.provider,
              ...(scope.host ? { host: scope.host } : {}),
              issueKey: createdIssue.key,
              url: createdIssue.url,
            });
          }}
          onCreatedIssue={(target, id) => {
            setCreateSheetOpen(false);
            navigation.navigate("IssueDetail", { ...target, id });
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}

function RequirementCreateSheet({
  projects,
  environmentLabel,
  defaultProject,
  defaultSource,
  busy: parentBusy,
  run,
  onClose,
  onCreatedLocal,
  onCreatedIssue,
  onTrackerCreated,
}: {
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly environmentId: EnvironmentId;
  }>;
  environmentLabel: (id: EnvironmentId) => string;
  defaultProject:
    | { readonly id: ProjectId; readonly title: string; readonly environmentId: EnvironmentId }
    | undefined;
  defaultSource: Exclude<RequirementSource, "all">;
  busy: boolean;
  run: (
    environmentId: EnvironmentId,
    input: WorkItemCommandInput,
  ) => Promise<{ readonly id: WorkItemId } | null>;
  onClose: () => void;
  onCreatedLocal: (environmentId: EnvironmentId, item: { readonly id: WorkItemId }) => void;
  onCreatedIssue: (target: Target, id: string) => void;
  onTrackerCreated: (
    scope: TrackerCreateTarget,
    created: { readonly key: string; readonly url: string },
    env: EnvironmentId,
  ) => void;
}) {
  const t = useUiTranslation();
  const [selectedProjectKey, setSelectedProjectKey] = useState(
    defaultProject ? `${defaultProject.environmentId}/${defaultProject.id}` : "",
  );
  const project =
    projects.find((entry) => `${entry.environmentId}/${entry.id}` === selectedProjectKey) ??
    projects[0];
  const config = useEnvironmentServerConfig(project?.environmentId ?? null);
  const canCreateLocal = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(project?.environmentId ?? null),
  );
  const canCreateIssue = useAtomValue(
    sourceControlEnvironment.createIssue.permissionAtom(project?.environmentId ?? null),
  );
  const localAllowed = Boolean(project && canCreateLocal && config?.workItems === true);
  const issueAllowed = Boolean(project && canCreateIssue);
  const trackerList = useEnvironmentQuery(
    project && config?.requirementIssueTrackers
      ? issueEnvironment.list({
          environmentId: project.environmentId,
          input: { state: "all", projectId: project.id, limit: 1 },
        })
      : null,
  );
  const trackerAllowed = useAtomValue(
    issueEnvironment.create.permissionAtom(project?.environmentId ?? null),
  );
  const trackable = trackerAllowed ? trackerCreateTargets(trackerList.data) : [];
  const [kind, setKind] = useState<string>(() => {
    if (defaultSource === "local" && !localAllowed && issueAllowed) return "github";
    if (defaultSource !== "local" && !issueAllowed && localAllowed) return "local";
    return defaultSource;
  });
  const [submitting, setSubmitting] = useState(false);

  if (!project) return null;

  const kindOptions = [
    ...trackable.map((scope) => ({
      value: trackerCreateTargetKey(scope),
      label: trackerCreateTargetLabel(scope, trackable, projects),
    })),
    ...(localAllowed ? [{ value: "local", label: t("Local work item") }] : []),
    ...(issueAllowed
      ? [
          { value: "github", label: t("GitHub Issue") },
          ...(isMeituanServiceEnabled(config?.settings, "requirements")
            ? [{ value: "meituan", label: t("MEP ONES") }]
            : []),
        ]
      : []),
  ];
  const activeKind = kindOptions.some((option) => option.value === kind)
    ? kind
    : trackable.find((scope) => scope.provider === kind)
      ? trackerCreateTargetKey(trackable.find((scope) => scope.provider === kind)!)
      : (kindOptions[0]?.value ?? "local");
  const trackerTarget = trackable.find((scope) => trackerCreateTargetKey(scope) === activeKind);

  return (
    <Sheet
      title={t("New requirement")}
      onClose={onClose}
      dismissDisabled={parentBusy || submitting}
      expanded
    >
      <ScreenScrollView
        className="flex-1"
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4 pb-12"
      >
        {projects.length > 1 ? (
          <IssuePicker
            label={t("Project")}
            value={`${project.environmentId}/${project.id}`}
            options={projects.map((candidate) => ({
              value: `${candidate.environmentId}/${candidate.id}`,
              label: `${environmentLabel(candidate.environmentId)} · ${candidate.title}`,
            }))}
            disabled={parentBusy || submitting}
            onChange={setSelectedProjectKey}
          />
        ) : null}
        {kindOptions.length > 1 ? (
          <IssuePicker
            label={t("Requirement source")}
            value={activeKind}
            options={kindOptions}
            disabled={parentBusy || submitting}
            onChange={setKind}
          />
        ) : null}
        {activeKind === "local" ? (
          <TaskEditor
            key={`${project.environmentId}/${project.id}`}
            environmentId={project.environmentId}
            projectId={project.id}
            item={null}
            disabled={!localAllowed || parentBusy || submitting}
            run={async (input) => {
              setSubmitting(true);
              const created = await run(project.environmentId, input).finally(() =>
                setSubmitting(false),
              );
              return created as Awaited<ReturnType<Parameters<typeof TaskEditor>[0]["run"]>>;
            }}
            onCancel={onClose}
            onSaved={(item) => onCreatedLocal(project.environmentId, item)}
          />
        ) : trackerTarget ? (
          <TrackerCreateForm
            key={trackerCreateTargetKey(trackerTarget)}
            target={trackerTarget}
            environmentId={project.environmentId}
            busy={submitting}
            setBusy={setSubmitting}
            created={(createdIssue) =>
              onTrackerCreated(trackerTarget, createdIssue, project.environmentId)
            }
          />
        ) : (
          <IssueCreateFormBody
            key={`${project.environmentId}/${project.id}/${activeKind}`}
            environmentId={project.environmentId}
            projectId={project.id}
            provider={activeKind === "meituan" ? "meituan" : "github"}
            allowProjectChange={false}
            onBusyChange={setSubmitting}
            onCreated={onCreatedIssue}
          />
        )}
      </ScreenScrollView>
    </Sheet>
  );
}

function TrackerCreateForm({
  target,
  environmentId,
  busy,
  setBusy,
  created,
}: {
  target: TrackerCreateTarget;
  environmentId: EnvironmentId;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  created: (created: { readonly key: string; readonly url: string }) => void;
}) {
  const t = useUiTranslation();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const create = useAtomCommand(issueEnvironment.create);
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const { provider: _provider, ...scope } = target;
    const result = await create({
      environmentId,
      input: { ...scope, title: title.trim(), body, labels: [], assignees: [] },
    });
    setBusy(false);
    if (result._tag === "Success") created(result.value);
  };
  return (
    <>
      <AppTextInput
        accessibilityLabel={t("Title")}
        placeholder={t("Title")}
        value={title}
        onChangeText={setTitle}
        maxLength={1024}
        editable={!busy}
      />
      <AppTextInput
        accessibilityLabel={t("Description")}
        placeholder={t("Description")}
        multiline
        maxLength={65536}
        editable={!busy}
        value={body}
        onChangeText={setBody}
      />
      <Button
        label={t("Create issue")}
        disabled={!title.trim() || busy}
        onPress={() => void submit()}
      />
    </>
  );
}

export function IssueDetailScreen({ route }: StaticScreenProps<Target & { id: string }>) {
  const target = route.params;
  const config = useEnvironmentServerConfig(target.environmentId);
  if (
    config?.requirementIssueTrackers &&
    target.scope &&
    (target.provider !== "meituan" || isMeituanServiceEnabled(config.settings, "requirements"))
  )
    return (
      <IssueRoute
        key={`${target.environmentId}/${target.projectId}/${target.host}/${target.scope}/${target.id}`}
        params={{ ...target, tracker: target.provider, scope: target.scope, issueKey: target.id }}
        renderSupplement={(detail) => <RequirementIssueExtras target={target} url={detail.url} />}
      />
    );
  return <LegacyIssueDetail target={target} />;
}

function LegacyIssueDetail({ target }: { target: Target & { id: string } }) {
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const { environmentId } = target;
  const config = useEnvironmentServerConfig(environmentId);
  const enabled =
    target.provider !== "meituan" || isMeituanServiceEnabled(config?.settings, "requirements");
  const result = useEnvironmentQuery(
    enabled ? sourceControlEnvironment.issueDetail({ environmentId, input: target }) : null,
  );
  const command = useAtomCommand(sourceControlEnvironment.setIssueState);
  const canWrite = useAtomValue(
    sourceControlEnvironment.setIssueState.permissionAtom(environmentId),
  );
  const [state, setState] = useState("");
  const [busy, setBusy] = useState(false);
  const styles = useMarkdownPreviewStyles();
  const project = useProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === target.projectId,
  );
  const update = async () => {
    if (!state) return;
    setBusy(true);
    await command({ environmentId, input: { ...target, state } });
    setBusy(false);
    result.refresh();
  };
  return (
    <SettingsScreen title={t("Issue details")}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {result.error ? <Text className="text-danger">{result.error}</Text> : null}
        {result.data ? (
          <>
            <View className="gap-3">
              <ProjectTag title={project?.title ?? target.projectId} />
              <Text className="text-xl font-t3-semibold">{result.data.title}</Text>
              <Text className="text-xs text-foreground-muted">
                #{target.id} · {result.data.state} ·{" "}
                {result.data.assignees.map((person) => person.label).join(", ") || t("Unassigned")}
              </Text>
            </View>
            <RequirementIssueExtras
              target={target}
              url={result.data.url}
              transitions={result.data.transitions}
            />
            <Disclosure title={t("Change status")}>
              <IssuePicker
                label={t("Change status")}
                value={state}
                options={result.data.transitions}
                onChange={setState}
                disabled={!canWrite || busy}
              />
              <Button
                label={t("Update")}
                disabled={!canWrite || busy || !state}
                onPress={() => void update()}
              />
            </Disclosure>
            <Disclosure title={t("Description")}>
              <SelectableMarkdownText
                markdown={result.data.body || t("No description.")}
                textStyle={styles.nativeTextStyle}
                onLinkPress={(url) => {
                  if (/^https?:\/\//u.test(url)) void Linking.openURL(url);
                }}
              />
            </Disclosure>
            <Button
              label={t("View original")}
              icon="arrow.up.right"
              onPress={() => void Linking.openURL(result.data!.url)}
            />
          </>
        ) : (
          <Text>
            {t(enabled ? "Loading..." : "This service is disabled. Saved settings are retained.")}
          </Text>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function RequirementIssueExtras({
  target,
  url,
  transitions,
}: {
  target: Target & { id: string };
  url: string;
  transitions?: ReadonlyArray<IssueOption>;
}) {
  const t = useUiTranslation();
  const { environmentId } = target;
  const config = useEnvironmentServerConfig(environmentId);
  const enabled =
    target.provider !== "meituan" || isMeituanServiceEnabled(config?.settings, "requirements");
  const branchesEnabled =
    enabled &&
    (target.provider !== "meituan" || isMeituanServiceEnabled(config?.settings, "sourceControl"));
  const tracking = useEnvironmentQuery(
    config?.workItemDelivery
      ? serverEnvironment.workItemsLive({ environmentId, input: { issueUrl: url } })
      : null,
  );
  const native = useEnvironmentQuery(
    !transitions && tracking.data?.item
      ? sourceControlEnvironment.issueDetail({ environmentId, input: target })
      : null,
  );
  const [busy, setBusy] = useState(false);
  const project = useProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === target.projectId,
  );
  const branches = useEnvironmentQuery(
    project && branchesEnabled
      ? sourceControlEnvironment.issueBranches({
          environmentId,
          input: { cwd: project.workspaceRoot, url },
        })
      : null,
  );
  const link = useAtomCommand(sourceControlEnvironment.updateBranchIssues);
  const linkAllowed = useAtomValue(
    sourceControlEnvironment.updateBranchIssues.permissionAtom(environmentId),
  );
  const canLink = linkAllowed && branchesEnabled;
  const [branch, setBranch] = useState("");
  const associate = async (name: string, action: "associate" | "disassociate") => {
    if (!project) return;
    setBusy(true);
    await link({
      environmentId,
      input: { cwd: project.workspaceRoot, branch: name, action, urls: [url] },
    });
    setBusy(false);
    branches.refresh();
  };
  return (
    <>
      {tracking.data?.item ? (
        <RequirementDeliveryPanel
          environmentId={environmentId}
          item={tracking.data.item}
          summary={tracking.data.items[0]?.deliverySummary}
          transitions={transitions ?? native.data?.transitions ?? []}
        />
      ) : null}
      <Disclosure title={t("Linked branches")}>
        <Text className="text-xs text-foreground-muted">
          {t(target.provider === "meituan" ? "Synced with MEP" : "Only in this environment")}
        </Text>
        {branches.error ? (
          <Text className="text-danger">
            {isBranchIssueError(branches.failure) && branches.failure.reason === "invalid-link"
              ? t("Branch links require a repository on the same platform as the issue.")
              : branches.error}
          </Text>
        ) : null}
        {branches.data
          ?.filter((entry) => entry.linked)
          .map((entry) => (
            <View key={entry.name} className="gap-2">
              <Text>{entry.name}</Text>
              <Button
                label={t("Unlink issue")}
                disabled={!canLink || busy}
                onPress={() => void associate(entry.name, "disassociate")}
              />
            </View>
          ))}
        <IssuePicker
          label={t("Choose branch")}
          value={branch}
          options={(branches.data ?? [])
            .filter((entry) => !entry.linked)
            .map((entry) => ({ value: entry.name, label: entry.name }))}
          onChange={setBranch}
          disabled={!canLink || busy}
        />
        <Button
          label={t("Link branch")}
          disabled={!canLink || busy || !branch}
          onPress={() => void associate(branch, "associate")}
        />
      </Disclosure>
    </>
  );
}

export function IssueCreateScreen({
  route,
}: StaticScreenProps<Target & { threadId?: ThreadId; autoFillFromThread?: boolean }>) {
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  return (
    <SettingsScreen title={t("New issue")}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <IssueCreateFormBody
          environmentId={route.params.environmentId}
          projectId={route.params.projectId}
          provider={route.params.provider}
          initialScope={route.params.scope}
          initialHost={route.params.host}
          threadId={route.params.threadId}
          autoFillFromThread={route.params.autoFillFromThread ?? false}
          allowProjectChange={!route.params.threadId}
          onCreated={(target, id) =>
            navigation.dispatch(StackActions.replace("IssueDetail", { ...target, id }))
          }
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function IssueCreateFormBody({
  environmentId,
  projectId: initialProjectId,
  provider: initialProvider,
  initialScope,
  initialHost,
  threadId,
  autoFillFromThread = false,
  allowProjectChange,
  onBusyChange,
  onCreated,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  provider: IssueProvider;
  initialScope?: string;
  initialHost?: string;
  threadId?: ThreadId;
  autoFillFromThread?: boolean;
  allowProjectChange: boolean;
  onBusyChange?: (busy: boolean) => void;
  onCreated: (target: Target, id: string) => void;
}) {
  const t = useUiTranslation();
  const uiLanguage = useUiLanguage();
  const [selectedSourceKey, setSelectedSourceKey] = useState<string | null>(null);
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      !project.isScratch &&
      (!isMultiRootProject(project) || project.id === initialProjectId),
  );
  const [projectId, setProjectId] = useState(initialProjectId);
  const [selectedProvider, setProvider] = useState<IssueProvider | null>(
    allowProjectChange ? null : initialProvider,
  );
  const config = useEnvironmentServerConfig(environmentId);
  const oidcQuery = useEnvironmentQuery(
    config?.environment?.capabilities?.meituanOidcAuth === true
      ? serverEnvironment.meituanOidc({ environmentId, input: {} })
      : null,
  );
  const savedMis = resolveMeituanCodeMis(
    config?.settings.sourceControlHosts.meituan,
    oidcQuery.data?.mis,
  );
  const defaultDevEndDate = defaultMeituanDevEndDate();
  const canGenerateDraft = useAtomValue(
    serverEnvironment.generateWorkItemDraft.permissionAtom(environmentId),
  );
  const generateDraft = useAtomCommand(serverEnvironment.generateWorkItemDraft, {
    reportFailure: false,
  });
  const canAssociate = useAtomValue(
    serverEnvironment.associateWorkItemIssue.permissionAtom(environmentId),
  );
  const associateIssue = useAtomCommand(serverEnvironment.associateWorkItemIssue);
  const sources = useEnvironmentQuery(
    sourceControlEnvironment.issueSources({
      environmentId,
      input: { projectIds: [projectId] },
    }),
  );
  const availableSources =
    sources.data?.[0]?.sources.filter(
      (source) =>
        source.provider !== "meituan" || isMeituanServiceEnabled(config?.settings, "requirements"),
    ) ?? [];
  const availableProviders = [...new Set(availableSources.map((source) => source.provider))];
  const platformSelected =
    availableProviders.length === 1 ||
    (selectedProvider !== null && availableProviders.includes(selectedProvider));
  const provider =
    availableProviders.length === 1
      ? availableProviders[0]!
      : (selectedProvider ?? initialProvider);
  const destinations = dedupeIssueSources(
    availableSources.filter((source) => source.provider === provider),
  );
  const sourceKey =
    selectedSourceKey ??
    (initialHost && initialScope
      ? issueSourceKey({ provider: initialProvider, host: initialHost, scope: initialScope })
      : "");
  const matchingDestinations =
    selectedSourceKey === null && !initialHost && initialScope
      ? destinations.filter((source) => source.scope === initialScope)
      : destinations;
  const destination = sourceKey
    ? destinations.find((source) => issueSourceKey(source) === sourceKey)
    : matchingDestinations.length === 1
      ? matchingDestinations[0]
      : undefined;
  const target: Target = { environmentId, projectId, provider, ...destination };
  const destinationLabel = provider === "github" ? t("GitHub repository") : t("MEP space ID");
  const [type, setType] = useState<(typeof IssueMetadataInput.Type)["type"]>("REQUIREMENT");
  const [subtype, setSubtype] = useState("");
  const [subtypeTouched, setSubtypeTouched] = useState(false);
  const [title, setTitle] = useState("");
  const [personQuery, setPersonQuery] = useState("");
  const [body, setBody] = useState("");
  const [assignee, setAssignee] = useState("");
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [settledAutoFillKey, setSettledAutoFillKey] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const userEditedRef = useRef(false);
  const allowed = useAtomValue(
    sourceControlEnvironment.createIssue.permissionAtom(target.environmentId),
  );
  const command = useAtomCommand(sourceControlEnvironment.createIssue, { reportFailure: false });
  const baseMetadata = useEnvironmentQuery(
    destination && platformSelected
      ? sourceControlEnvironment.issueMetadata({
          environmentId: target.environmentId,
          input: { ...target, type, subtype: "", query: "" },
        })
      : null,
  );
  const subtypes = baseMetadata.data?.subtypes ?? [];
  const effectiveSubtype = subtypeTouched || subtype ? subtype : (subtypes[0]?.value ?? "");
  const subtypeMetadata = useEnvironmentQuery(
    destination && platformSelected && effectiveSubtype
      ? sourceControlEnvironment.issueMetadata({
          environmentId: target.environmentId,
          input: { ...target, type, subtype: effectiveSubtype, query: personQuery },
        })
      : null,
  );
  const metadata = effectiveSubtype ? subtypeMetadata : baseMetadata;
  const metadataFields = metadata.data?.fields ?? [];
  const hasAssignedField = metadataFields.some((field) => field.variable === "assigned");
  const effectiveAssignee =
    assigneeTouched || assignee
      ? assignee
      : target.provider === "meituan" && savedMis
        ? savedMis
        : "";
  const fieldValue = (variable: string) =>
    variable in fields
      ? (fields[variable] ?? "")
      : target.provider === "meituan" && variable === MEITUAN_DEV_END_DATE_FIELD
        ? (defaultDevEndDate ?? "")
        : target.provider === "meituan" && variable === "assigned"
          ? effectiveAssignee
          : "";
  const metadataLoading = baseMetadata.isPending || subtypeMetadata.isPending;
  const metadataError = subtypeMetadata.error ?? baseMetadata.error;
  const missingRequiredFields = metadataFields
    .filter((field) => field.required && !fieldValue(field.variable).trim())
    .map((field) => field.label);
  const submitBlockReason =
    busy || uncertain || Boolean(metadataError)
      ? null
      : metadataLoading
        ? t("Loading fields...")
        : !platformSelected || !projectId || !destination
          ? t("Select a destination first.")
          : target.provider === "meituan" && !effectiveSubtype
            ? subtypes.length === 0
              ? t("No subtypes available.")
              : t("Select a subtype to continue.")
            : !title.trim()
              ? t("Enter a title to create.")
              : missingRequiredFields.length > 0
                ? t("Required: {fields}", {
                    fields: missingRequiredFields.join(uiLanguage === "zh-CN" ? "、" : ", "),
                  })
                : null;
  const people = useEnvironmentQuery(
    destination && platformSelected
      ? sourceControlEnvironment.issuePeople({
          environmentId: target.environmentId,
          input: { ...target, query: personQuery },
        })
      : null,
  );
  const peopleOptions =
    effectiveAssignee && !(people.data ?? []).some((option) => option.value === effectiveAssignee)
      ? [{ value: effectiveAssignee, label: effectiveAssignee }, ...(people.data ?? [])]
      : (people.data ?? []);
  const autoFillKey =
    autoFillFromThread &&
    threadId !== undefined &&
    config?.workItemDraftGeneration === true &&
    canGenerateDraft
      ? `${environmentId}:${projectId}:${threadId}`
      : null;
  const isGenerating = generating || (autoFillKey !== null && settledAutoFillKey !== autoFillKey);
  const runAutoFill = useStableCallback((isCancelled: () => boolean) => {
    if (!autoFillKey || !threadId) return;
    void generateDraft({ environmentId, input: { projectId, threadId } }).then((result) => {
      if (isCancelled()) return;
      setSettledAutoFillKey(autoFillKey);
      const translate = translateUi.bind(null, uiLanguage);
      if (result._tag === "Success") {
        setDraftError(null);
        if (!userEditedRef.current) {
          setTitle(result.value.title);
          setBody(formatWorkItemDraftBody(result.value, translate));
        }
      } else {
        const failure = squashAtomCommandFailure(result);
        setDraftError(
          failure instanceof Error
            ? translate(failure.message)
            : translate("Could not generate a draft. Try again or fill in the fields manually."),
        );
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the initial AI draft from the server when opening from a thread
  useEffect(() => {
    if (!autoFillKey || !threadId || !projectId) return;
    let cancelled = false;
    runAutoFill(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [autoFillKey, projectId, runAutoFill, threadId]);
  const submit = async () => {
    if (!destination || !platformSelected) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    const resolvedFields: Record<string, string> = { ...fields };
    if (
      target.provider === "meituan" &&
      !(MEITUAN_DEV_END_DATE_FIELD in resolvedFields) &&
      defaultDevEndDate &&
      metadataFields.some((field) => field.variable === MEITUAN_DEV_END_DATE_FIELD)
    ) {
      resolvedFields[MEITUAN_DEV_END_DATE_FIELD] = defaultDevEndDate;
    }
    const assignedFieldValue = hasAssignedField ? fieldValue("assigned").trim() : "";
    if (hasAssignedField && assignedFieldValue && !("assigned" in resolvedFields)) {
      resolvedFields.assigned = assignedFieldValue;
    }
    const result = await command({
      environmentId: target.environmentId,
      input: {
        ...target,
        title,
        body,
        type,
        subtype: effectiveSubtype,
        assignees: hasAssignedField ? [] : effectiveAssignee ? [effectiveAssignee] : [],
        fields: resolvedFields,
      },
    });
    if (result._tag === "Success") {
      if (threadId && canAssociate) {
        await associateIssue({
          environmentId: target.environmentId,
          input: {
            projectId: target.projectId,
            threadId,
            issue: {
              provider: destination.provider,
              repository: destination.scope,
              id: result.value.id,
              url: result.value.url,
            },
            title: (result.value.title || title).trim().slice(0, 300) || `#${result.value.id}`,
          },
        });
      }
      setBusy(false);
      onBusyChange?.(false);
      onCreated(target, result.value.id);
      return;
    }
    setBusy(false);
    onBusyChange?.(false);
    const failure = squashAtomCommandFailure(result);
    setError(
      isIssueError(failure)
        ? [t(failure.message), ...(failure.fields ?? []).map((field) => t(field.message))].join(
            "\n",
          )
        : failure instanceof Error
          ? t(failure.message)
          : t("Could not create issue."),
    );
    if (
      failure &&
      typeof failure === "object" &&
      "reason" in failure &&
      failure.reason === "outcome-unknown"
    )
      setUncertain(true);
  };
  return (
    <>
      {allowProjectChange ? (
        <IssuePicker
          label={t("Project")}
          value={projectId}
          options={projects.map((project) => ({ value: project.id, label: project.title }))}
          disabled={busy}
          onChange={(value) => {
            setProjectId(ProjectId.make(value));
            setProvider(null);
            setAssignee("");
            setAssigneeTouched(false);
            setPersonQuery("");
            setSelectedSourceKey("");
            setSubtype("");
            setSubtypeTouched(false);
            setFields({});
          }}
        />
      ) : null}
      {availableProviders.length > 1 ? (
        <IssuePicker
          label={t("Choose platform")}
          value={selectedProvider ?? ""}
          options={availableProviders.map((value) => ({
            value,
            label: value === "github" ? t("GitHub Issues") : t("MEP ONES"),
          }))}
          disabled={busy}
          onChange={(value) => {
            setProvider(value === "github" ? "github" : "meituan");
            setAssignee("");
            setAssigneeTouched(false);
            setPersonQuery("");
            setSelectedSourceKey("");
            setSubtype("");
            setSubtypeTouched(false);
            setFields({});
          }}
        />
      ) : null}
      <DraftFillButton
        environmentId={target.environmentId}
        projectId={target.projectId}
        threadId={threadId}
        context={[title, body].filter(Boolean).join("\n\n")}
        disabled={busy || uncertain || isGenerating}
        onBusyChange={setGenerating}
        onError={setDraftError}
        onDraft={(draft) => {
          userEditedRef.current = true;
          setDraftError(null);
          setTitle(draft.title);
          setBody(formatWorkItemDraftBody(draft, t));
        }}
      />
      {isGenerating ? (
        <Text className="text-xs text-foreground-muted">{t("Generating draft...")}</Text>
      ) : draftError ? (
        <Text className="text-xs text-foreground-muted">{draftError}</Text>
      ) : null}
      {destinations.length > 1 || (destinations.length === 1 && !destination) ? (
        <IssuePicker
          label={destinationLabel}
          value={destination ? issueSourceKey(destination) : ""}
          options={destinations.map((source) => ({
            value: issueSourceKey(source),
            label: source.provider === "github" ? `${source.host}/${source.scope}` : source.scope,
          }))}
          onChange={(value) => {
            setSelectedSourceKey(value);
            setAssignee("");
            setAssigneeTouched(false);
            setPersonQuery("");
            setSubtype("");
            setSubtypeTouched(false);
            setFields({});
          }}
        />
      ) : null}
      {target.provider === "meituan" ? (
        <>
          <IssuePicker
            label={t("Work item type")}
            value={type}
            options={[
              { value: "REQUIREMENT", label: t("Requirement") },
              { value: "DEVTASK", label: t("Task") },
              { value: "DEFECT", label: t("Defect") },
            ]}
            onChange={(value) => {
              setType(value as typeof type);
              setSubtype("");
              setSubtypeTouched(false);
              setFields({});
            }}
          />
          <IssuePicker
            label={t("Subtype")}
            value={effectiveSubtype}
            options={subtypes}
            onChange={(value) => {
              setSubtype(value);
              setSubtypeTouched(true);
              setFields({});
            }}
          />
        </>
      ) : null}
      <AppTextInput
        accessibilityLabel={t("Title")}
        placeholder={t("Title")}
        value={title}
        onChangeText={(value) => {
          userEditedRef.current = true;
          setTitle(value);
        }}
        editable={!busy}
        maxLength={256}
      />
      <AppTextInput
        accessibilityLabel={t("Description")}
        placeholder={t("Description")}
        multiline
        value={body}
        onChangeText={(value) => {
          userEditedRef.current = true;
          setBody(value);
        }}
        editable={!busy}
      />
      <AppTextInput
        accessibilityLabel={t("Search people")}
        placeholder={t("Search people")}
        onSubmitEditing={(event) => setPersonQuery(event.nativeEvent.text)}
        returnKeyType="search"
        editable={!busy}
      />
      {!hasAssignedField ? (
        <IssuePicker
          label={t("Assignee")}
          value={effectiveAssignee}
          options={[{ value: "", label: t("Unassigned") }, ...peopleOptions]}
          onChange={(value) => {
            setAssignee(value);
            setAssigneeTouched(true);
          }}
          disabled={busy}
        />
      ) : null}
      {metadataFields.map((field) => {
        const value = fieldValue(field.variable);
        const selectOptions =
          field.variable === "assigned" &&
          field.options.length > 0 &&
          value &&
          !field.options.some((option) => option.value === value)
            ? [
                {
                  value,
                  label: peopleOptions.find((option) => option.value === value)?.label ?? value,
                },
                ...field.options,
              ]
            : field.options;
        return (
          <View key={field.variable} className="gap-2">
            <Text>
              {field.label}
              {field.required ? " *" : ""}
            </Text>
            {selectOptions.length && field.multiple ? (
              selectOptions.map((option) => (
                <ListToggleRow
                  key={option.value}
                  label={option.label}
                  disabled={busy}
                  value={value.split(",").includes(option.value)}
                  onValueChange={(checked) => {
                    const selected = value
                      .split(",")
                      .filter(Boolean)
                      .filter((entry) => entry !== option.value);
                    setFields({
                      ...fields,
                      [field.variable]: [...selected, ...(checked ? [option.value] : [])].join(","),
                    });
                  }}
                />
              ))
            ) : selectOptions.length ? (
              <IssuePicker
                label={field.label}
                value={value}
                options={selectOptions}
                onChange={(nextValue) => setFields({ ...fields, [field.variable]: nextValue })}
                disabled={busy}
              />
            ) : (
              <AppTextInput
                accessibilityLabel={field.label}
                value={value}
                onChangeText={(nextValue) => setFields({ ...fields, [field.variable]: nextValue })}
                editable={!busy}
              />
            )}
          </View>
        );
      })}
      {error || metadataError ? (
        <Text className="text-danger">{error ?? metadataError}</Text>
      ) : null}
      {submitBlockReason ? (
        <Text className="text-xs text-foreground-muted">{submitBlockReason}</Text>
      ) : null}
      <Button
        label={t("Create issue")}
        icon="plus"
        loading={busy}
        disabled={
          !destination ||
          !platformSelected ||
          !allowed ||
          !title.trim() ||
          uncertain ||
          metadataLoading ||
          Boolean(metadataError) ||
          missingRequiredFields.length > 0 ||
          (target.provider === "meituan" && !effectiveSubtype)
        }
        onPress={() => void submit()}
      />
    </>
  );
}
