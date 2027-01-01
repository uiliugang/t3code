import { isImageAttachment } from "../../types";
import { useAtomValue } from "@effect/atom-react";
import type { BotLedgerDelivery } from "@t3tools/client-runtime/bot-ledger";
import { useBotHandoffImages } from "./BotHandoffImages";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { supportsVerifiedRuns } from "@t3tools/client-runtime/work-item";
import { BotLedgerContent } from "./BotLedgerContent";
import {
  resetBotLedgerFilterPreferences,
  resolveBotLedgerAssigned,
  useBotLedgerPreferences,
  withBotLedgerProjectId,
} from "./botLedgerPreferences";
import { useBotLedger } from "./useBotLedger";
import type { LedgerIssue } from "./botLedgerEntries";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuCheckboxItem,
} from "../ui/menu";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isMultiRootProject } from "@t3tools/client-runtime/state/repository-scope-picker";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  IssueTrackerKind,
  isMeituanServiceEnabled,
  parseBranchIssueUrl,
  type WorkItemCommandInput,
  type EnvironmentId,
  type IssueProvider,
  type ProjectId,
  type WorkItemId,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  HistoryIcon,
  Columns3Icon,
  ListIcon,
  ChevronDownIcon,
  SlidersHorizontalIcon,
  SearchIcon,
  FolderIcon,
  LayersIcon,
  XIcon,
} from "lucide-react";
import { Suspense, lazy, useEffect, useState, useRef } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePanelCopyReferenceShortcut } from "../../hooks/useActiveCopyReferenceTarget";
import { useEnvironmentSettings } from "../../hooks/useSettings";

import { filterNonBotProjects, localizedBotName } from "../../lib/bot";
import { buildBotIssuePrompt, buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
import {
  resolveBotLedgerIssueUrlTarget,
  resolveDetailEnvironmentId,
} from "../../lib/botLedgerRoute";
import { cn, randomUUID } from "../../lib/utils";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import {
  isUnscopedLinearIssue,
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../../rightPanelStore";
import { useProjects, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequirementCreateMenu } from "../requirements/RequirementBoardActions";
import { IssueCreateDialog, TrackerCreateDialog } from "../requirements/IssueCreateDialog";
import { isRequirementTracker, requirementSelection } from "../requirements/requirementPanelSearch";
import { IssueDetailPanel } from "../requirements/IssueDetailPanel";
import { IssueDetailPanel as TrackerIssueDetailPanel } from "../issue/IssueDetailPanel";
import {
  requirementTrackerLabel,
  type RequirementSource,
  type TrackerCreateTarget,
} from "@t3tools/client-runtime/work-item";
import { PullRequestDetailPanel } from "../pullRequest/PullRequestDetailPanel";
import { PullRequestMarkdownPanelContext } from "../pullRequest/PullRequestMarkdown";
import { RightPanelTabs } from "../RightPanelTabs";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkItemDetailPanel } from "../work-items/WorkItemsPage";
import { BOT_TOPBAR_WRAP_CLASS } from "./botTopbar";
import type { BotSearch, BotSearchPatch } from "../../routes/_chat.bot";
import type { RequirementsSearch } from "../../routes/_chat.requirements";

const TrackerIssuesView = lazy(() =>
  import("../issue/IssuesPage").then((module) => ({ default: module.TrackerIssuesView })),
);

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();
// A stable empty list keeps the deep-link effect from re-running while the ledger is loading.
const EMPTY_ITEMS: readonly WorkItemSummary[] = [];

function isPanelSurface(
  surface: RightPanelSurface | null | undefined,
): surface is
  | Extract<RightPanelSurface, { kind: "work-item" }>
  | Extract<RightPanelSurface, { kind: "requirement-issue" }>
  | Extract<RightPanelSurface, { kind: "issue" }>
  | Extract<RightPanelSurface, { kind: "pull-request" }> {
  return (
    surface?.kind === "work-item" ||
    surface?.kind === "requirement-issue" ||
    surface?.kind === "issue" ||
    surface?.kind === "pull-request"
  );
}

function getShortcutContext() {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: true,
    isDesktop: false,
  };
}

export function BotLedgerView({
  environmentId,
  search,
  updateSearch,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly search: BotSearch;
  readonly updateSearch: (patch: BotSearchPatch) => void;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const botName = localizedBotName(serverConfigs.get(environmentId)?.settings.botName, m);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const { environments: allEnvironments } = useEnvironments();
  const narrow = useMediaQuery("max-sm");
  const { active: panelAnimationsActive, durationMs } = usePanelAnimationSettings();

  const [preferences, setPreferences] = useBotLedgerPreferences();
  const ledgerTab = search.ledgerTab ?? "ledger";
  const includeHistory = search.includeHistory ?? preferences.includeHistory ?? false;

  const environmentBaseProjects = filterNonBotProjects(
    projects,
    threadShells,
    serverConfigs,
  ).filter(
    (project) =>
      project.environmentId === environmentId && !project.isScratch && project.archivedAt === null,
  );
  const savedProjectId = preferences.projectIdByEnvironment?.[environmentId];
  const resolvedSavedProjectId =
    savedProjectId !== undefined &&
    environmentBaseProjects.some(
      (project) => project.id === savedProjectId && !isMultiRootProject(project),
    )
      ? savedProjectId
      : null;
  const projectId = search.projectId ?? resolvedSavedProjectId;
  const environmentProjects = environmentBaseProjects.filter(
    (project) => !isMultiRootProject(project) || project.id === projectId,
  );
  const workItemsQuery = useEnvironmentQuery(
    serverEnvironment.workItemsLive({
      environmentId,
      input: { limit: 100, ...(projectId ? { projectId } : {}) },
    }),
  );
  const ledgerLoading = workItemsQuery.data === null && workItemsQuery.isPending;
  const ledgerError = workItemsQuery.data === null ? workItemsQuery.error : null;
  const items = workItemsQuery.data?.items ?? EMPTY_ITEMS;
  const config = serverConfigs.get(environmentId);
  const canComplete = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "complete_todo" }),
  );
  const canStart = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "start_delivery" }),
  );
  const board = (search.ledgerLayout ?? preferences.ledgerLayout) !== "list";
  const [query, setQuery] = useState(search.q ?? "");
  const assigned = resolveBotLedgerAssigned(search.assignee, preferences.assigned);
  const oldestFirst = preferences.oldestFirst;
  const [todoFolded, setTodoFolded] = useState(false);
  const todoInput = useRef<HTMLTextAreaElement>(null);
  const source = search.source ?? preferences.source;
  const canCreate = useAtomValue(serverEnvironment.mutateWorkItem.permissionAtom(environmentId));
  const canConfirmScope = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "confirm_scope" }),
  );
  const canRefreshDelivery = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, { reportFailure: false });
  const refreshDelivery = useAtomCommand(serverEnvironment.refreshWorkItemDelivery, {
    reportFailure: false,
  });
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan, {
    reportFailure: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const todoImages = useBotHandoffImages();
  const [todoText, setTodoText] = useState("");
  const [todoProjectId, setTodoProjectId] = useState<ProjectId | null>(null);

  const [creatingIssue, setCreatingIssue] = useState<IssueProvider | null>(null);
  const [creatingTracker, setCreatingTracker] = useState<TrackerCreateTarget | null>(null);
  const [createMenuRequested, setCreateMenuRequested] = useState(false);
  // The command palette can land here with `create=external`; keep the picker open until the
  // reader closes it, then clear the flag so closing does not reopen it.
  const createMenuOpen = search.create === "external" || createMenuRequested;
  const onCreateMenuOpenChange = (open: boolean) => {
    setCreateMenuRequested(open);
    if (!open) updateSearch({ create: undefined });
  };

  const projectNames = new Map(
    projects
      .filter((project) => project.environmentId === environmentId && !project.isScratch)
      .map((project) => [project.id, project.title]),
  );
  const effectiveProjectId =
    environmentProjects.find((project) => project.id === (todoProjectId ?? projectId))?.id ??
    environmentProjects[0]?.id ??
    null;
  const { excludedEnvironmentIds: globalExcludedEnvironmentIds } = useGlobalEnvironmentFilter(
    allEnvironments.map((environment) => environment.environmentId),
  );
  const connectedEnvironments = filterVisibleEnvironments(
    allEnvironments.filter((environment) =>
      connectedEnvironmentIds.includes(environment.environmentId),
    ),
    globalExcludedEnvironmentIds,
  );

  const ledger = useBotLedger({
    environmentId,
    enabled:
      !!config &&
      ledgerTab !== "issues" &&
      connectedEnvironments.some((env) => env.environmentId === environmentId),
    trackerSupported: config?.requirementIssueTrackers === true,
    nextCursor: workItemsQuery.data?.nextCursor,
    meituanEnabled,
    items,
    projectNames,
    source,
    projectId,
    query,
    assigned,
    oldestFirst,
    includeHistory,
  });
  const historyLabel = includeHistory
    ? gt`Hide history`
    : ledger.hidden
      ? gt`Include history (${{ count: ledger.hidden }})`
      : gt`Include history`;
  const sourceLabels: Record<RequirementSource, string> = {
    all: gt`All sources`,
    local: gt`Personal todos`,
    ...requirementTrackerLabel,
  };
  const updateAssigned = (next: boolean) => {
    setPreferences((current) => ({ ...current, assigned: next }));
    if (search.assignee !== undefined) updateSearch({ assignee: undefined });
  };
  const updateOldestFirst = (next: boolean) => {
    setPreferences((current) => ({ ...current, oldestFirst: next }));
  };
  const reset = () => {
    setQuery("");
    setPreferences((current) => resetBotLedgerFilterPreferences(current, environmentId));
    updateSearch({
      projectId: undefined,
      source: undefined,
      q: undefined,
      assignee: undefined,
      includeHistory: undefined,
    });
  };
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, REQUIREMENTS_PANEL_REF),
  );
  const selectedSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, REQUIREMENTS_PANEL_REF),
  );
  const panelSurface = isPanelSurface(selectedSurface) ? selectedSurface : null;
  const panelOpen = rightPanelState.isOpen && panelSurface !== null;
  const presenceValue = {
    activeSurface: panelSurface,
    surfaces: rightPanelState.surfaces.filter(isPanelSurface),
  };
  const presence = usePanelPresence(
    panelOpen,
    presenceValue,
    panelAnimationsActive,
    REQUIREMENTS_PANEL_REF.threadId,
    durationMs,
  );
  const renderedSurface = presence.value?.activeSurface ?? null;
  const panelEnvironmentId =
    (renderedSurface?.environmentId as EnvironmentId | undefined) ?? environmentId;
  usePanelCopyReferenceShortcut({
    panelRef: REQUIREMENTS_PANEL_REF,
    fallbackEnvironmentId: panelEnvironmentId,
    fallbackIssueUrl: search.issueUrl,
    thread: null,
    enabled: ledgerTab !== "issues",
  });
  const panelConfig = useAtomValue(serverEnvironment.configValueAtom(panelEnvironmentId));

  const selectSurfaceInUrl = (surface: RightPanelSurface | null) =>
    updateSearch(requirementSelection(surface));
  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    useRightPanelStore.getState().closeSurfaces(
      REQUIREMENTS_PANEL_REF,
      surfaces.map(({ id }) => id),
    );
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };
  const closeSurface = (surface: RightPanelSurface) => closeSurfaces([surface]);
  // The sheet form has no chrome of its own on touch, so the header always carries an explicit
  // close control that also clears the deep-link selection from the URL.
  const closeRightPanel = () => {
    useRightPanelStore.getState().close(REQUIREMENTS_PANEL_REF);
    selectSurfaceInUrl(null);
  };
  const panelControls = (
    <div className="flex items-center gap-1 [-webkit-app-region:no-drag]">
      <Button size="icon-xs" variant="ghost" aria-label={gt`Close panel`} onClick={closeRightPanel}>
        <XIcon aria-hidden strokeWidth={1.5} />
      </Button>
    </div>
  );

  const openWorkItem = (item: WorkItemSummary) => {
    useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
      environmentId,
      workItemId: item.id,
      title: item.title,
    });
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };
  const openDeliveryIssue = (delivery: BotLedgerDelivery) => {
    const issue = delivery.item.issue;
    if (issue === undefined) return;
    useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
      environmentId,
      projectId: delivery.item.projectId as ProjectId,
      provider: issue.provider,
      scope: issue.repository,
      issueId: issue.id,
      url: issue.url,
      title: delivery.item.title,
    });
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        REQUIREMENTS_PANEL_REF,
      ),
    );
  };

  // Mirror requirements deep links: an incoming selection opens its detail surface, and an empty
  // one closes the panel left over from a previous surface.
  const detailEnvironmentId = resolveDetailEnvironmentId(search, environmentId);
  const { workItemId, issueId, issueProjectId, issueScope, pullRequest } = search;
  const issueProvider = search.issueProvider ?? search.provider ?? "meituan";
  const issueTracker = search.issueTracker;
  const unscopedIssue =
    issueId !== undefined &&
    issueProjectId !== undefined &&
    isUnscopedLinearIssue(
      issueTracker && issueScope ? issueTracker : issueProvider,
      search.issueUrl,
    );
  const structuredSelection =
    workItemId !== undefined ||
    (issueId !== undefined && issueProjectId !== undefined && !unscopedIssue) ||
    pullRequest !== undefined;

  // Structured deep links never read the loaded item list, so an open work item, issue or pull
  // request cannot re-run its effect every time the list reference changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects browser history and deep links in the shared panel
  useEffect(() => {
    const panels = useRightPanelStore.getState();
    if (workItemId !== undefined)
      panels.openWorkItem(REQUIREMENTS_PANEL_REF, {
        environmentId: detailEnvironmentId,
        workItemId,
      });
    else if (issueId !== undefined && issueProjectId !== undefined && !unscopedIssue) {
      const target = {
        environmentId: detailEnvironmentId,
        projectId: issueProjectId,
        ...(search.issueHost ? { host: search.issueHost } : {}),
        ...(search.issueUrl ? { url: search.issueUrl } : {}),
      };
      if (issueTracker && issueScope)
        panels.openIssue(REQUIREMENTS_PANEL_REF, {
          ...target,
          tracker: issueTracker,
          scope: issueScope,
          key: issueId,
        });
      else
        panels.openRequirementIssue(REQUIREMENTS_PANEL_REF, {
          ...target,
          provider: issueProvider,
          ...(issueScope ? { scope: issueScope } : {}),
          issueId,
        });
    } else if (pullRequest !== undefined)
      panels.openPullRequest(REQUIREMENTS_PANEL_REF, {
        environmentId: detailEnvironmentId,
        projectId: pullRequest.projectId,
        repository: pullRequest.repository,
        number: pullRequest.number,
        ...(pullRequest.host ? { host: pullRequest.host } : {}),
        ...(pullRequest.target ? { target: pullRequest.target } : {}),
        ...(pullRequest.url ? { url: pullRequest.url } : {}),
      });
    else if (!search.issueUrl) {
      if (selectActiveRightPanelSurface(panels.byThreadKey, REQUIREMENTS_PANEL_REF) !== null)
        panels.close(REQUIREMENTS_PANEL_REF);
    }
  }, [
    detailEnvironmentId,
    issueId,
    issueProjectId,
    issueProvider,
    issueScope,
    issueTracker,
    pullRequest,
    search.issueHost,
    search.issueUrl,
    unscopedIssue,
    workItemId,
  ]);

  // An `issueUrl`-only deep link has to resolve against the loaded items, so it gets its own
  // effect. A URL that resolves to nothing closes the stale drawer instead of leaving it behind.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves an issue URL deep link against the loaded ledger
  useEffect(() => {
    if (structuredSelection || search.issueUrl === undefined) return;
    const panels = useRightPanelStore.getState();
    // A cross-environment link must not match this environment's loaded items or wait on them.
    const sameEnvironment = detailEnvironmentId === environmentId;
    const target = resolveBotLedgerIssueUrlTarget({
      issueUrl: search.issueUrl,
      isPending: sameEnvironment ? workItemsQuery.isPending : false,
      items: sameEnvironment ? items : EMPTY_ITEMS,
      matchLoadedItems: sameEnvironment,
      issueProjectId,
      environmentId: detailEnvironmentId,
    });
    if (target === null) {
      if (selectActiveRightPanelSurface(panels.byThreadKey, REQUIREMENTS_PANEL_REF) !== null)
        panels.close(REQUIREMENTS_PANEL_REF);
      return;
    }
    if (target.kind === "wait") return;
    if (target.kind === "work-item")
      panels.openWorkItem(REQUIREMENTS_PANEL_REF, {
        environmentId: target.environmentId,
        workItemId: target.workItemId,
        title: target.title,
      });
    else
      panels.openIssue(REQUIREMENTS_PANEL_REF, {
        environmentId: target.environmentId,
        projectId: target.projectId,
        tracker: target.tracker,
        scope: target.scope,
        key: target.key,
        url: target.url,
      });
  }, [
    detailEnvironmentId,
    environmentId,
    issueProjectId,
    items,
    search.issueUrl,
    structuredSelection,
    workItemsQuery.isPending,
  ]);

  const confirmScope = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canConfirmScope || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:confirm`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(randomUUID()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not confirm the delivery scope`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const refreshDeliveryStatus = async (item: WorkItemSummary) => {
    if (!canRefreshDelivery || busyId !== null) return;
    setBusyId(`${item.id}:refresh`);
    const result = await refreshDelivery({ environmentId, input: { id: item.id as WorkItemId } });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not refresh delivery`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };

  const createMcm = async (delivery: BotLedgerDelivery) => {
    if (busyId !== null) return;
    const activeThreadId = delivery.item.deliverySummary?.activeMcmThreadId;
    if (activeThreadId !== undefined) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: activeThreadId },
      });
      return;
    }
    if (!canCreateMcm) return;
    setBusyId(`${delivery.item.id}:create_mcm`);
    const result = await createMcmPlan({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      workItemsQuery.refresh();
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not create the MCM plan`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
    }
  };

  const skipRelease = async (delivery: BotLedgerDelivery) => {
    const summary = delivery.item.deliverySummary;
    if (!canSkipRelease || !canRefreshDelivery || busyId !== null || summary === undefined) return;
    setBusyId(`${delivery.item.id}:skip_release`);
    const result = await mutateWorkItem({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(randomUUID()),
        id: delivery.item.id as WorkItemId,
        expectedVersion: delivery.item.version,
        scopeRevision: summary.revision,
      },
    });
    if (result._tag !== "Success") {
      setBusyId(null);
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not skip release`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        });
      }
      return;
    }
    const refreshResult = await refreshDelivery({
      environmentId,
      input: { id: delivery.item.id as WorkItemId },
    });
    setBusyId(null);
    workItemsQuery.refresh();
    if (refreshResult._tag === "Success") {
      const syncError = refreshResult.value.item.delivery?.syncError;
      if (syncError && /completed state/iu.test(syncError)) {
        openWorkItem(delivery.item);
        toastManager.add({
          type: "info",
          title: gt`Choose the completed ONES state`,
          description: gt`Release was skipped. Select a completed state to finish this delivery.`,
        });
      }
      return;
    }
    if (!isAtomCommandInterrupted(refreshResult)) {
      toastManager.add({
        type: "error",
        title: gt`Could not refresh delivery`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(refreshResult), m) ?? gt`Try again.`,
      });
    }
  };

  const createTodo = async () => {
    const text = todoText.trim();
    const images = todoImages.images;
    if (
      (!text && !images.length) ||
      effectiveProjectId === null ||
      !canCreate ||
      busyId !== null ||
      todoImages.preparingCount
    )
      return;
    if (images.length && config?.workItemImages !== true) {
      toastManager.add({
        type: "error",
        title: gt`This environment does not support todo images.`,
      });
      return;
    }
    const [firstLine = "", ...body] = text.split("\n");
    const title = firstLine.trim() || gt`Image todo`;
    const longTitle = title.length > 300;
    setBusyId("new-todo");
    const save = async () => {
      for (const image of images) startAttachmentUpload({ environmentId, image });
      if (images.length) await awaitAttachmentUploads(images.map((image) => image.id));
      const uploaded = getUploadedAttachments({ environmentId, images });
      if (!uploaded || !uploaded.every(isImageAttachment)) {
        toastManager.add({ type: "error", title: gt`Could not upload the images. Try again.` });
        return;
      }
      const result = await mutateWorkItem({
        environmentId,
        input: {
          type: "create",
          commandId: CommandId.make(randomUUID()),
          projectId: effectiveProjectId,
          title: longTitle ? title.slice(0, 299).replace(/[\uD800-\uDBFF]$/u, "") + "…" : title,
          description: longTitle ? text : body.join("\n"),
          ...(uploaded.length ? { images: uploaded } : {}),
          constraints: [],
          acceptanceCriteria: [],
          priority: "P2",
          sources: [],
        },
      });
      if (result._tag === "Success") {
        setTodoText("");
        for (const image of images) todoImages.removeImage(image.id);
        workItemsQuery.refresh();
        return;
      }
      if (!isAtomCommandInterrupted(result))
        toastManager.add({
          type: "error",
          title: gt`Could not create the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        });
    };
    await save()
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not create the todo`,
          description: thrownErrorMessage(error, m) ?? gt`Try again.`,
        });
      })
      .finally(() => {
        releaseDraftAttachments(images);
        setBusyId(null);
      });
  };

  const changeItem = async (input: WorkItemCommandInput, title: string) => {
    if (!canCreate || busyId !== null) return;
    setBusyId("id" in input ? input.id : input.commandId);
    const result = await mutateWorkItem({ environmentId, input });
    setBusyId(null);
    if (result._tag === "Success") workItemsQuery.refresh();
    else if (!isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
  };
  const versioned = (item: WorkItemSummary) => ({
    commandId: CommandId.make(randomUUID()),
    id: item.id,
    expectedVersion: item.version,
  });
  const changeTodo = (item: WorkItemSummary, action: "complete" | "reopen" | "archive") => {
    if (action === "complete")
      return changeItem(
        { ...versioned(item), type: "complete_todo" },
        gt`Could not complete the todo`,
      );
    if (action === "reopen" && !item.archived)
      return changeItem({ ...versioned(item), type: "reopen" }, gt`Could not reopen the todo`);
    return changeItem(
      { ...versioned(item), type: "archive", archived: action === "archive" },
      action === "archive" ? gt`Could not archive the todo` : gt`Could not reopen the todo`,
    );
  };
  const startDelivery = (entry: LedgerIssue) => {
    const issue = parseBranchIssueUrl(entry.issue.url);
    if (!issue || issue.provider !== entry.provider || !canStart) return;
    return changeItem(
      {
        commandId: CommandId.make(randomUUID()),
        type: "start_delivery",
        projectId: entry.projectId,
        issue,
        title: entry.title.slice(0, 300),
      },
      gt`Could not start delivery`,
    );
  };
  const openIssue = (entry: LedgerIssue) => {
    const panels = useRightPanelStore.getState();
    const common = {
      environmentId,
      projectId: entry.projectId,
      host: entry.host,
      url: entry.issue.url,
    };
    if (entry.scope && entry.issue.stateInfo)
      panels.openIssue(REQUIREMENTS_PANEL_REF, {
        ...common,
        scope: entry.scope,
        tracker: entry.provider,
        key: entry.issue.id,
      });
    else
      panels.openRequirementIssue(REQUIREMENTS_PANEL_REF, {
        ...common,
        provider: entry.provider,
        ...(entry.scope ? { scope: entry.scope } : {}),
        issueId: entry.issue.id,
        title: entry.title,
      });
    selectSurfaceInUrl(selectActiveRightPanelSurface(panels.byThreadKey, REQUIREMENTS_PANEL_REF));
  };
  const research = (entry: LedgerIssue) => {
    queueBotHandoff(
      environmentId,
      buildBotIssuePrompt(
        {
          title: entry.title,
          provider: entry.provider,
          issueId: entry.issue.id,
          url: entry.issue.url,
          intent: "research",
        },
        m,
      ),
    );
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };
  const handOffWorkItem = (item: WorkItemSummary) => {
    const projectTitle = projects.find(
      (project) => project.environmentId === environmentId && project.id === item.projectId,
    )?.title;
    const prompt = buildBotWorkItemPrompt(
      {
        title: item.title,
        workItemId: item.id,
        projectTitle,
        intent: "implement",
      },
      m,
    );
    // The Bot page drains this into whatever thread it settles on, so a stale configured thread
    // cannot swallow the prompt.
    queueBotHandoff(environmentId, prompt);
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };

  const renderedRequirementIssue =
    renderedSurface?.kind === "requirement-issue"
      ? renderedSurface
      : renderedSurface?.kind === "issue" &&
          isRequirementTracker(renderedSurface.tracker) &&
          panelConfig?.requirementIssueTrackers === true
        ? { ...renderedSurface, provider: renderedSurface.tracker, issueId: renderedSurface.key }
        : null;
  const renderedIssueProject = renderedRequirementIssue
    ? projects.find(
        (project) =>
          project.environmentId === panelEnvironmentId &&
          project.id === renderedRequirementIssue.projectId,
      )
    : undefined;

  const issuesSearch = search as unknown as RequirementsSearch;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* The ledger column is a container query context: the inline right panel squeezes it far
          below the viewport, so rows must respond to their own width, not the window's. */}
      <div
        className={cn(
          "@container/ledger flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          panelOpen ? "max-sm:hidden" : null,
        )}
      >
        <div className={cn(BOT_TOPBAR_WRAP_CLASS, "border-b border-border/60 py-2")}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Back`}
            onClick={ledgerTab === "issues" ? () => updateSearch({ ledgerTab: undefined }) : onBack}
          >
            <ArrowLeftIcon aria-hidden />
          </Button>
          <h1 className="min-w-0 flex-1 text-base font-semibold tracking-tight @[580px]/ledger:text-xl">
            {ledgerTab === "issues" ? gt`Issues` : gt`Requirements & deliveries`}
          </h1>
          {ledgerTab !== "issues" ? (
            <>
              <ToggleGroup
                variant="segmented"
                aria-label={gt`Ledger view`}
                value={[board ? "board" : "list"]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "list" || value === "board") {
                    setPreferences((current) => ({ ...current, ledgerLayout: value }));
                    updateSearch({ ledgerLayout: value });
                  }
                }}
              >
                <Toggle value="list" aria-label={gt`List`}>
                  <ListIcon aria-hidden />
                  <span className="hidden @[580px]/ledger:inline">{gt`List`}</span>
                </Toggle>
                <Toggle value="board" aria-label={gt`Board`}>
                  <Columns3Icon aria-hidden />
                  <span className="hidden @[580px]/ledger:inline">{gt`Board`}</span>
                </Toggle>
              </ToggleGroup>
              <Button
                size="sm"
                variant={includeHistory ? "selected-outline" : "ghost-muted"}
                aria-label={historyLabel}
                title={historyLabel}
                onClick={() => {
                  const next = !includeHistory;
                  setPreferences((current) => ({ ...current, includeHistory: next }));
                  updateSearch({ includeHistory: next ? true : undefined });
                }}
              >
                <HistoryIcon aria-hidden />
                <span className="hidden @[750px]/ledger:inline">{historyLabel}</span>
              </Button>
            </>
          ) : null}
          <div>
            <RequirementCreateMenu
              includeLocal={false}
              todo={
                ledgerTab !== "issues" && canCreate && effectiveProjectId
                  ? {
                      label: gt`Personal todo`,
                      onClick: () => {
                        setQuery("");
                        setTodoFolded(false);
                        if (source !== "all" && source !== "local") {
                          setPreferences((current) => ({ ...current, source: "all" }));
                          updateSearch({ source: undefined, create: undefined });
                        } else {
                          updateSearch({ create: undefined });
                        }
                        requestAnimationFrame(() => todoInput.current?.focus());
                      },
                    }
                  : undefined
              }
              environments={connectedEnvironments.filter(
                (environment) => environment.environmentId === environmentId,
              )}
              {...(projectId ? { projectId } : {})}
              createTrackerIssue={(_id, target) => setCreatingTracker(target)}
              createIssue={(_id, provider) => setCreatingIssue(provider)}
              createLocal={() => undefined}
              open={createMenuOpen}
              onOpenChange={onCreateMenuOpenChange}
            />
          </div>
        </div>

        {ledgerTab === "issues" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center p-6">
                  <Spinner />
                </div>
              }
            >
              <TrackerIssuesView
                search={issuesSearch}
                updateSearch={updateSearch}
                panelRef={REQUIREMENTS_PANEL_REF}
                renderedSurface={renderedSurface}
                fallbackEnvironmentId={environmentId}
              />
            </Suspense>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3 px-3 pt-3 @[640px]/ledger:px-5 @[640px]/ledger:pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 basis-full @[610px]/ledger:flex-1">
                <InputGroup>
                  <InputGroupAddon>
                    <SearchIcon aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="search"
                    aria-label={gt`Search requirements and todos`}
                    placeholder={gt`Search by title, number or project`}
                    value={query}
                    maxLength={200}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  {query ? (
                    <InputGroupAddon align="inline-end">
                      <Button
                        variant="ghost-muted"
                        size="icon-xs"
                        aria-label={gt`Clear search`}
                        onClick={() => setQuery("")}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
              </div>
              <Menu>
                <MenuTrigger
                  render={<Button size="sm" variant={projectId ? "selected-outline" : "outline"} />}
                >
                  <FolderIcon aria-hidden />
                  <span data-privacy="project" className="max-w-28 truncate">
                    {projectId ? (projectNames.get(projectId) ?? gt`No project`) : gt`All projects`}
                  </span>
                  <ChevronDownIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="start">
                  <MenuRadioGroup
                    value={projectId ?? ""}
                    onValueChange={(value) => {
                      const nextProjectId = environmentProjects.find(
                        (project) => project.id === value,
                      )?.id;
                      setTodoProjectId(null);
                      setPreferences((current) =>
                        withBotLedgerProjectId(current, environmentId, nextProjectId ?? null),
                      );
                      updateSearch({ projectId: nextProjectId });
                    }}
                  >
                    <MenuRadioItem closeOnClick value="">{gt`All projects`}</MenuRadioItem>
                    {environmentProjects.map((project) => (
                      <MenuRadioItem closeOnClick key={project.id} value={project.id}>
                        <span data-privacy="project">{project.title}</span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
              <Menu>
                <MenuTrigger
                  render={
                    <Button size="sm" variant={source === "all" ? "outline" : "selected-outline"} />
                  }
                >
                  <LayersIcon aria-hidden />
                  {sourceLabels[source]}
                  <ChevronDownIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuRadioGroup
                    value={source}
                    onValueChange={(value) => {
                      const nextSource = value as RequirementSource;
                      setPreferences((current) => ({ ...current, source: nextSource }));
                      updateSearch({
                        source: nextSource === "all" ? undefined : nextSource,
                      });
                    }}
                  >
                    {Object.entries(sourceLabels).map(([key, label]) => (
                      <MenuRadioItem closeOnClick key={key} value={key}>
                        {label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="sm"
                      aria-label={gt`Filters`}
                      variant={assigned || oldestFirst ? "selected-outline" : "outline"}
                    />
                  }
                >
                  <SlidersHorizontalIcon aria-hidden />
                  <span className="hidden @[425px]/ledger:inline">{gt`Filters`}</span>
                  {assigned || oldestFirst ? Number(assigned) + Number(oldestFirst) : null}
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuCheckboxItem
                    checked={assigned}
                    onCheckedChange={updateAssigned}
                  >{gt`Issues assigned to me`}</MenuCheckboxItem>
                  <MenuCheckboxItem
                    checked={oldestFirst}
                    onCheckedChange={updateOldestFirst}
                  >{gt`Oldest first`}</MenuCheckboxItem>
                  <MenuSeparator />
                  <MenuItem onClick={reset}>{gt`Reset filters`}</MenuItem>
                  <MenuItem
                    onClick={() => updateSearch({ ledgerTab: "issues" })}
                  >{gt`Browse all issues`}</MenuItem>
                </MenuPopup>
              </Menu>
            </div>
            {ledger.errors.length ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
              >
                <span className="line-clamp-2 min-w-0 wrap-anywhere">{ledger.errors[0]}</span>
                <Button variant="ghost" size="xs" onClick={ledger.refresh}>{gt`Retry`}</Button>
              </div>
            ) : null}
            {ledgerLoading ? (
              <p className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
                <Spinner size="xs" />
                {gt`Loading ledger…`}
              </p>
            ) : ledgerError !== null ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs"
              >
                <span className="min-w-0 break-words text-destructive-foreground">
                  {ledgerError.trim() === "" ? gt`Could not load the ledger.` : ledgerError}
                </span>
                <Button size="xs" variant="outline" onClick={() => workItemsQuery.refresh()}>
                  {gt`Retry`}
                </Button>
              </div>
            ) : (
              <BotLedgerContent
                showVerifiedRuns={supportsVerifiedRuns(config?.environment?.capabilities)}
                board={board}
                columns={ledger.columns}
                projectNames={projectNames}
                nowMs={ledger.nowMs}
                todoFolded={todoFolded}
                setTodoFolded={setTodoFolded}
                loadingIssues={ledger.isPending}
                projects={environmentProjects}
                canStart={canStart && config?.workItemLedgerActions === true}
                canComplete={canComplete && config?.workItemLedgerActions === true}
                searching={!!query.trim()}
                showComposer={!query.trim() && (source === "all" || source === "local")}
                todoInput={todoInput}
                todoImages={todoImages}
                supportsImages={config?.workItemImages === true}
                effectiveProjectId={effectiveProjectId}
                todoText={todoText}
                canCreate={canCreate}
                busyId={busyId}
                canConfirmScope={canConfirmScope}
                canRefreshDelivery={canRefreshDelivery}
                canCreateMcm={canCreateMcm}
                canSkipRelease={canSkipRelease}
                meituanEnabled={meituanEnabled}
                onSelectProject={setTodoProjectId}
                onTodoText={setTodoText}
                onCreateTodo={() => void createTodo()}
                onChangeTodo={(item, action) => void changeTodo(item, action)}
                onViewIssue={openIssue}
                onResearch={research}
                onStart={(entry) => void startDelivery(entry)}
                onMove={(item, status) =>
                  void changeItem(
                    { ...versioned(item), type: "move", status },
                    gt`Could not move the requirement`,
                  )
                }
                botName={botName}
                onHandOff={(item) => handOffWorkItem(item)}
                onOpen={openWorkItem}
                onOpenIssue={openDeliveryIssue}
                onConfirmScope={(delivery) => void confirmScope(delivery)}
                onRefresh={(item) => void refreshDeliveryStatus(item)}
                onCreateMcm={(delivery) => void createMcm(delivery)}
                onSkipRelease={(delivery) => void skipRelease(delivery)}
              />
            )}
            {ledger.hasMore ? (
              <div className="flex justify-center pb-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={ledger.isPending}
                  onClick={ledger.more}
                >{gt`Load more`}</Button>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {presence.present && renderedSurface ? (
        <RightPanelTabs
          selectionScope={scopedThreadKey(REQUIREMENTS_PANEL_REF)}
          mode={narrow ? "sheet" : "inline"}
          layoutControls={panelControls}
          open={rightPanelState.isOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContext}
          widthStorageKey="t3code:bot-ledger-panel-width"
          defaultWidth={typeof window === "undefined" ? 560 : Math.floor(window.innerWidth / 2)}
          surfaces={presence.value?.surfaces ?? []}
          environmentId={panelEnvironmentId}
          activeSurfaceId={renderedSurface.id}
          pendingSurfaceIds={EMPTY_SET}
          previewSessions={EMPTY_RECORD}
          desktopByTabId={EMPTY_RECORD}
          terminalLabelsById={EMPTY_MAP}
          onActivate={(surface) => {
            useRightPanelStore.getState().activateSurface(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(surface);
          }}
          onCloseSurface={closeSurface}
          onCloseSelectedSurfaces={closeSurfaces}
          onCloseOtherSurfaces={(surface) => {
            useRightPanelStore.getState().closeOtherSurfaces(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(surface);
          }}
          onCloseSurfacesToRight={(surface) => {
            useRightPanelStore.getState().closeSurfacesToRight(REQUIREMENTS_PANEL_REF, surface.id);
            selectSurfaceInUrl(
              selectActiveRightPanelSurface(
                useRightPanelStore.getState().byThreadKey,
                REQUIREMENTS_PANEL_REF,
              ),
            );
          }}
          onCloseAllSurfaces={() => {
            useRightPanelStore.getState().closeAllSurfaces(REQUIREMENTS_PANEL_REF);
            selectSurfaceInUrl(null);
          }}
          onMoveSurfaces={(surfaceIds, targetId) =>
            useRightPanelStore.getState().moveSurfaces(REQUIREMENTS_PANEL_REF, surfaceIds, targetId)
          }
          onCopyFilePath={() => undefined}
          onAddBrowser={() => undefined}
          onAddBrowserInProfile={() => undefined}
          onAddTerminal={() => undefined}
          onAddDiff={() => undefined}
          onAddFiles={() => undefined}
          onAddPullRequest={() => undefined}
          onAddPullRequests={() => undefined}
          onAddDevice={() => undefined}
          browserAvailable={false}
          terminalAvailable={false}
          diffAvailable={false}
          filesAvailable={false}
          pullRequestAvailable={false}
          pullRequestsAvailable={false}
          deviceAvailable={false}
        >
          <PullRequestMarkdownPanelContext value={REQUIREMENTS_PANEL_REF}>
            {renderedSurface.kind === "work-item" ? (
              <WorkItemDetailPanel
                key={renderedSurface.id}
                embedded
                panelRef={REQUIREMENTS_PANEL_REF}
                environmentId={panelEnvironmentId}
                id={renderedSurface.workItemId as WorkItemId}
              />
            ) : renderedRequirementIssue ? (
              <IssueDetailPanel
                key={renderedSurface.id}
                embedded
                panelRef={REQUIREMENTS_PANEL_REF}
                environmentId={panelEnvironmentId}
                target={{
                  projectId: renderedRequirementIssue.projectId as ProjectId,
                  provider: renderedRequirementIssue.provider,
                  ...(renderedRequirementIssue.host ? { host: renderedRequirementIssue.host } : {}),
                  ...(renderedRequirementIssue.scope
                    ? { scope: renderedRequirementIssue.scope }
                    : {}),
                  ...("url" in renderedRequirementIssue && renderedRequirementIssue.url
                    ? { url: renderedRequirementIssue.url }
                    : {}),
                }}
                id={renderedRequirementIssue.issueId}
                cwd={renderedIssueProject?.workspaceRoot ?? ""}
                projectTitle={
                  renderedIssueProject
                    ? renderedIssueProject.isScratch
                      ? gt`No project`
                      : renderedIssueProject.title
                    : renderedRequirementIssue.projectId
                }
                changed={() => workItemsQuery.refresh()}
                onPullRequestOpened={() =>
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  )
                }
              />
            ) : renderedSurface.kind === "issue" ? (
              <TrackerIssueDetailPanel
                key={renderedSurface.id}
                environmentId={panelEnvironmentId}
                reference={{
                  projectId: renderedSurface.projectId as ProjectId,
                  tracker: renderedSurface.tracker as IssueTrackerKind,
                  ...(renderedSurface.host ? { host: renderedSurface.host } : {}),
                  scope: renderedSurface.scope,
                  key: renderedSurface.key,
                  ...(renderedSurface.url ? { url: renderedSurface.url } : {}),
                }}
                onSelectPullRequest={(reference) => {
                  useRightPanelStore.getState().openPullRequest(REQUIREMENTS_PANEL_REF, {
                    ...reference,
                    environmentId: panelEnvironmentId,
                  });
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  );
                }}
                onSelectIssue={({ host, ...reference }) => {
                  useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
                    ...reference,
                    ...(host === undefined ? {} : { host }),
                    environmentId: panelEnvironmentId,
                  });
                  selectSurfaceInUrl(
                    selectActiveRightPanelSurface(
                      useRightPanelStore.getState().byThreadKey,
                      REQUIREMENTS_PANEL_REF,
                    ),
                  );
                }}
              />
            ) : renderedSurface.kind === "pull-request" ? (
              <PullRequestDetailPanel
                key={renderedSurface.id}
                getShortcutContext={getShortcutContext}
                shortcutsEnabled={panelSurface?.id === renderedSurface.id}
                environmentId={panelEnvironmentId}
                sourceUrl={renderedSurface.url}
                reference={{
                  projectId: renderedSurface.projectId as ProjectId,
                  repository: renderedSurface.repository,
                  number: renderedSurface.number,
                  ...(renderedSurface.host ? { host: renderedSurface.host } : {}),
                  ...(renderedSurface.target ? { target: renderedSurface.target } : {}),
                }}
              />
            ) : null}
          </PullRequestMarkdownPanelContext>
        </RightPanelTabs>
      ) : null}

      {creatingTracker ? (
        <TrackerCreateDialog
          environmentId={environmentId}
          target={creatingTracker}
          close={() => setCreatingTracker(null)}
          created={(issueId, _title, issueUrl) => {
            useRightPanelStore.getState().openIssue(REQUIREMENTS_PANEL_REF, {
              environmentId,
              projectId: creatingTracker.projectId,
              tracker: creatingTracker.provider,
              scope: creatingTracker.scope,
              ...(creatingTracker.host ? { host: creatingTracker.host } : {}),
              key: issueId,
              url: issueUrl,
            });
            setCreatingTracker(null);
            workItemsQuery.refresh();
            ledger.refresh();
            updateSearch(
              requirementSelection(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  REQUIREMENTS_PANEL_REF,
                ),
              ),
            );
          }}
        />
      ) : null}
      {creatingIssue ? (
        <IssueCreateDialog
          environmentId={environmentId}
          provider={creatingIssue}
          projects={environmentProjects}
          {...(projectId ? { initialProjectId: projectId } : {})}
          close={() => setCreatingIssue(null)}
          created={(issue, target) => {
            setCreatingIssue(null);
            workItemsQuery.refresh();
            ledger.refresh();
            useRightPanelStore.getState().openRequirementIssue(REQUIREMENTS_PANEL_REF, {
              environmentId,
              ...target,
              issueId: issue.id,
              url: issue.url,
              title: issue.title,
            });
            updateSearch(
              requirementSelection(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  REQUIREMENTS_PANEL_REF,
                ),
              ),
            );
          }}
        />
      ) : null}
    </div>
  );
}
