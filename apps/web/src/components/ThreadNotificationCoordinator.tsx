import { commandNotifications } from "./terminal/commandNotifications";
import { getMessages, msg, mSource } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isBotLaneThreadId,
  isMeituanServiceEnabled,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import {
  resolveActiveBotRouteThreadRef,
  resolveThreadNavigationRouteNow,
} from "../lib/botThreadRoute";
import { resolveRequirementsDestinationNow } from "../lib/requirementsRoute";
import { isPrivacyModeEnabled } from "../privacy/privacyMode";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { toastManager } from "./ui/toast";
import { serverEnvironment } from "../state/server";
import { readLocalApi } from "../localApi";
import { translateUi } from "@t3tools/shared/uiLocale";
import { boundedAdd } from "@t3tools/shared/boundedSet";
import { formatAutoMergeStopReason } from "../hooks/useThreadAutoMergeAction";
import { formatAutoMergeSettlementSkipReason } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { hasUnseenPermissionDenial } from "@t3tools/client-runtime/state/thread-settled";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  isMultiRootProject,
  type ThreadRepositoryPathInput,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { resolveActiveExcludedEnvironmentIds } from "./sidebar/sidebarPreferences";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

const RESTING_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** No run is working or queued, and no background work holds the last run's completion. */
const isAtRest = (thread: OrchestrationV2ThreadShell) =>
  RESTING_STATUSES.has(thread.status) && (thread.pendingBackgroundTasks ?? []).length === 0;

/** Whether the row shows a run that ended after the one in the older row. A rollback shows an earlier one. */
const hasNewerResult = (older: OrchestrationV2ThreadShell, row: OrchestrationV2ThreadShell) =>
  row.latestRunId !== older.latestRunId &&
  (row.latestRunCompletedAt?.epochMilliseconds ?? -Infinity) >
    (older.latestRunCompletedAt?.epochMilliseconds ?? -Infinity);

/** Stands in for a resting side chat's prior state once a newer result lands. */
const NOTHING_ANNOUNCED: ThreadNotificationObservation = {
  attention: null,
  requestId: null,
  settled: false,
  completedAt: null,
  backgroundWake: false,
};
interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  /** Side chats at rest since first seen. Their rows stay underived until a new run shows. */
  readonly restingSideChats: Map<ThreadId, OrchestrationV2ThreadShell>;
  reconnecting: boolean;
  autoMergeOutcomesInitialized: boolean;
  readonly announcedAutoMergeOutcomes: Set<string>;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      notification: Notification;
      visitedAtMs: number;
    }
  >();
  const badged = new Set<string>();
  const macDesktop = window.desktopBridge?.getClientPlatform() === "darwin";
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let notificationSequence = 0;
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  let matchesProjectScope: ((thread: ThreadRepositoryPathInput) => boolean) | null = null;
  let excludedEnvironmentIds: ReadonlySet<EnvironmentId> = new Set();
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    !excludedEnvironmentIds.has(environmentId) &&
    (matchesProjectScope !== null
      ? matchesProjectScope(thread)
      : scopedProjectKeys === null ||
        scopedProjectKeys.has(`${environmentId}:${thread.projectId}`));

  const activeThread = () => {
    const params = (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
    if (params.environmentId !== undefined && params.threadId !== undefined) return params;
    return (
      resolveActiveBotRouteThreadRef({
        location: router.state.location,
        connectedEnvironmentIds: registry.get(environmentSummaries.connectedEnvironmentIdsAtom),
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        readServerConfig: (environmentId) =>
          registry.get(serverEnvironment.configValueAtom(environmentId)),
      }) ?? {}
    );
  };
  /** The thread in the open tab of the route thread's panel. */
  const activePanelThreadId = (byThreadKey = useRightPanelStore.getState().byThreadKey) => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return null;
    const activeRef = { environmentId, threadId };
    if (isThreadPoppedOut(activeRef)) return null;
    const surface = selectActiveRightPanelSurface(byThreadKey, activeRef);
    return surface?.kind === "thread" ? surface.threadId : null;
  };
  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  const forgetNotification = (tag: string, notification: Notification) => {
    if (pending.get(tag)?.notification !== notification) return;
    pending.delete(tag);
    if (badged.delete(tag)) setNotificationBadge(badged.size);
  };
  const trackNotification = (
    environmentId: EnvironmentId,
    thread: EnvironmentThreadShell,
    notification: Notification,
  ) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    pending.get(tag)?.notification.close();
    pending.set(tag, {
      environmentId,
      threadId: thread.id,
      notification,
      visitedAtMs: visitedAtMs(thread),
    });
    badged.add(tag);
    setNotificationBadge(badged.size);
    if (macDesktop) {
      notification.addEventListener("close", () => forgetNotification(tag, notification));
    }
  };
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    const entry = pending.get(tag);
    if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) return;
    // Refocusing the already-open thread also marks it visited.
    if (macDesktop) {
      const active = activeThread();
      if (
        (document.hasFocus() &&
          active.environmentId === environmentId &&
          active.threadId === thread.id) ||
        isThreadPopoutFocused(entry)
      )
        return;
    }
    entry.notification.close();
    forgetNotification(tag, entry.notification);
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const closeThreadNotifications = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    if (macDesktop) {
      const tag = threadNotificationTag(environmentId, threadId);
      const entry = pending.get(tag);
      if (entry && !badged.has(tag)) {
        entry.notification.close();
        forgetNotification(tag, entry.notification);
      }
    }
  };
  const closePanelThreadNotifications = () => {
    const { environmentId } = activeThread();
    const threadId = activePanelThreadId();
    if (environmentId === undefined || threadId === null) return;
    closeThreadNotifications(environmentId, threadId);
  };
  const closeOpenedThreadNotifications = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    closeThreadNotifications(environmentId, threadId);
    closePanelThreadNotifications();
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        excludedEnvironmentIds.has(ref.environmentId) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeToasts(shouldClose);
    const count = badged.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    badged.clear();
    setNotificationBadge(0);
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    m: MessageResolver,
  ) => {
    const { thread, status } = state;
    if (
      !inProjectScope(environmentId, thread) ||
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const active = activeThread();
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const threadRef = { environmentId, threadId: thread.id };
    // A thread watched in its own focused window needs no toast or OS notification.
    if (isThreadPopoutFocused(threadRef)) return;
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      // The main window has only a placeholder for a popped-out thread.
      (active.environmentId !== environmentId ||
        active.threadId !== thread.id ||
        isThreadPoppedOut(threadRef))
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        // The CSS mask reacts to the root flag, so the toast swaps without a remount.
        description: <span data-privacy="title">{thread.title}</span>,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            void router.navigate(resolveThreadNavigationRouteNow(threadRef, thread));
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const windows = isWindowsPlatform(navigator.platform);
    const tag = threadNotificationTag(environmentId, thread.id);
    try {
      const notification = new Notification(title, {
        // The OS surface cannot be masked by CSS, so keep the real title out of it.
        body: isPrivacyModeEnabled() ? m(msg("Thread")) : thread.title,
        // Windows closes a toast that reuses a tag as soon as it shows, so its click never fires;
        // trackNotification closes the thread's previous one instead.
        tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && windows,
      });
      trackNotification(environmentId, thread, notification);
      notification.addEventListener("click", () => {
        notification.close();
        if (revealThreadPopout(threadRef)) return;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate(resolveThreadNavigationRouteNow(threadRef, thread));
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[ThreadNotificationObservation | undefined, NotificationState]> = [];
    let restingCount = 0;
    for (const rawThread of threads) {
      const sideChat = rawThread.lineage.sideChat === true;
      if (
        isBotLaneThreadId(rawThread.id) ||
        (!sideChat &&
          isShownUnderParent(
            { environmentId, threadId: rawThread.id },
            rawThread.lineage,
            delegatedUnderParent,
          ))
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      let newResult = false;
      if (sideChat && prior === undefined) {
        const resting = entry.restingSideChats.get(rawThread.id);
        newResult = resting !== undefined && hasNewerResult(resting, rawThread);
        if (!newResult && isAtRest(rawThread)) {
          entry.restingSideChats.set(rawThread.id, rawThread);
          restingCount += 1;
          continue;
        }
        entry.restingSideChats.delete(rawThread.id);
      }
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      // A waiting guest must not hide a side chat's result, or answering them announces it again.
      let status = resolveThreadListStatus(
        sideChat ? { ...thread, pendingGuestMessageCount: 0 } : thread,
      );
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      const needsAttention =
        status === "input" ||
        status === "action" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled =
        completed && (hasUnseenPermissionDenial(thread) || !monitorHoldsWakeCompletion(rawThread));
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([newResult ? NOTHING_ANNOUNCED : prior, state]);
      closeVisitedPending(environmentId, thread);
    }
    if (entry.restingSideChats.size > restingCount) {
      const listed = new Set(threads.map((thread) => thread.id));
      for (const threadId of entry.restingSideChats.keys()) {
        if (!listed.has(threadId)) entry.restingSideChats.delete(threadId);
      }
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    const isInitialAutoMergeSnapshot = !entry.autoMergeOutcomesInitialized;
    entry.autoMergeOutcomesInitialized = true;
    const hiddenThreadKeys = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    for (const state of next.values()) {
      const { raw: rawThread, thread } = state;
      const threadRef = { environmentId, threadId: rawThread.id };
      const toastKey = threadKey(threadRef);
      for (const link of rawThread.pullRequests ?? []) {
        const outcome = link.autoMergeOutcome;
        if (outcome === undefined) continue;
        const key = `${rawThread.id}:${link.host}:${link.repository}#${link.number}:${outcome.at}:${outcome.status}`;
        if (entry.announcedAutoMergeOutcomes.has(key)) continue;
        boundedAdd(entry.announcedAutoMergeOutcomes, key, 1000);
        if (isInitialAutoMergeSnapshot) continue;
        if (!inProjectScope(environmentId, thread) || hiddenThreadKeys.has(toastKey)) continue;
        const settings = getClientSettings();
        const t = (text: string, vars?: Readonly<Record<string, string | number>>) =>
          translateUi(settings.uiLanguage, text, vars);
        const title =
          outcome.status === "merged"
            ? outcome.settlement === "deferred"
              ? t("Merged #{number}; will settle when turn ends", { number: link.number })
              : outcome.settlement === "skipped"
                ? t("Merged #{number}; thread left open", { number: link.number })
                : t("Merged #{number} and settled", { number: link.number })
            : t("Auto-merge cancelled for #{number}", { number: link.number });
        const reason =
          outcome.status === "cancelled"
            ? formatAutoMergeStopReason(outcome.reason, outcome.detail, t)
            : outcome.settlement === "skipped"
              ? formatAutoMergeSettlementSkipReason(outcome.settlementReason, t)
              : null;
        const needsAttention = outcome.status === "cancelled" || outcome.settlement === "skipped";
        const desktopDescription = reason ? `${thread.title} · ${reason}` : thread.title;
        const openThread = () => {
          if (revealThreadPopout(threadRef)) return;
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId: rawThread.id },
          });
        };
        if (hasNotificationSound(settings.notificationMode)) {
          void playNotificationSound(needsAttention ? "input" : "completion", () =>
            hasNotificationSound(getClientSettings().notificationMode),
          );
        }
        if (settings.inAppNotificationsEnabled && !isThreadPopoutFocused(threadRef)) {
          const toastId: ToastId = toastManager.add({
            onRemove: (): void => forgetToast(toastKey, toastId),
            type: needsAttention ? "warning" : "success",
            title,
            description: (
              <>
                <span data-privacy="title">{thread.title}</span>
                {reason ? ` · ${reason}` : null}
              </>
            ),
            actionProps: {
              children: t("Open thread"),
              onClick: () => {
                toastManager.close(toastId);
                openThread();
              },
            },
          });
          openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
        }
        if (
          hasDesktopNotifications(settings.notificationMode) &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted" &&
          document.visibilityState !== "visible" &&
          !isThreadPopoutFocused(threadRef)
        ) {
          try {
            const notification = new Notification(title, {
              body: isPrivacyModeEnabled() ? (reason ?? t("Thread")) : desktopDescription,
              tag: `auto-merge:${environmentId}:${rawThread.id}:${link.number}`,
              silent: true,
            });
            notification.addEventListener("click", () => {
              notification.close();
              window.focus();
              void window.desktopBridge?.revealWindow().catch(() => undefined);
              openThread();
            });
          } catch {
            /* Notification delivery can be unavailable in a remote browser. */
          }
        }
      }
    }
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet:
          state.raw.latestRunStopRequested === true ||
          state.raw.latestRunQuiet === true ||
          state.raw.latestRunCompletionSilent === true ||
          !inProjectScope(environmentId, state.thread),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    let stopDeliveryAlerts = () => {};
    let deliveryAlertsInitialized = false;
    let deliveryAlertsEnabled = false;
    const announcedDeliveryAlerts = new Set<string>();
    const unsubscribeDeliveryConfig = registry.subscribe(
      serverEnvironment.configValueAtom(environmentId),
      (config) => {
        const nextEnabled = config?.workItemDelivery === true;
        if (nextEnabled === deliveryAlertsEnabled) return;
        deliveryAlertsEnabled = nextEnabled;
        stopDeliveryAlerts();
        stopDeliveryAlerts = () => {};
        if (!nextEnabled) {
          deliveryAlertsInitialized = false;
          return;
        }
        stopDeliveryAlerts = registry.subscribe(
          serverEnvironment.workItemsLive({
            environmentId,
            input: { attentionOnly: true, limit: 100 },
          }),
          (result) => {
            const snapshot = AsyncResult.getOrElse(result, () => null);
            if (snapshot === null) return;
            if (!deliveryAlertsInitialized) {
              deliveryAlertsInitialized = true;
              for (const item of snapshot.items) {
                if (!item.issue || !item.deliverySummary || item.archived) continue;
                const summary = item.deliverySummary;
                boundedAdd(
                  announcedDeliveryAlerts,
                  `${item.id}:${summary.revision}:${summary.progress}:${summary.error ?? ""}`,
                  1000,
                );
              }
              return;
            }
            for (const item of snapshot.items) {
              if (!item.issue || !item.deliverySummary || item.archived) continue;
              const summary = item.deliverySummary;
              const key = `${item.id}:${summary.revision}:${summary.progress}:${summary.error ?? ""}`;
              if (announcedDeliveryAlerts.has(key)) continue;
              boundedAdd(announcedDeliveryAlerts, key, 1000);
              const settings = getClientSettings();
              const title = translateUi(settings.uiLanguage, "Delivery needs attention");
              const open = () => {
                const destination = resolveRequirementsDestinationNow(
                  {
                    environmentId,
                    provider: item.issue!.provider,
                    issueId: item.issue!.id,
                    issueProjectId: item.projectId,
                    issueScope: item.issue!.repository,
                  },
                  environmentId,
                );
                void (destination.to === "/bot"
                  ? router.navigate({ to: "/bot", search: destination.search })
                  : router.navigate({ to: "/requirements", search: destination.search }));
              };
              if (settings.inAppNotificationsEnabled)
                toastManager.add({
                  type: "warning",
                  title,
                  description: item.title,
                  actionProps: {
                    children: translateUi(settings.uiLanguage, "Open requirement"),
                    onClick: open,
                  },
                });
              if (
                hasDesktopNotifications(settings.notificationMode) &&
                typeof Notification !== "undefined" &&
                Notification.permission === "granted" &&
                document.visibilityState !== "visible"
              ) {
                try {
                  const notification = new Notification(title, {
                    body: item.title,
                    tag: `delivery:${environmentId}:${item.id}`,
                    silent: true,
                  });
                  notification.addEventListener("click", open);
                } catch {
                  /* Notification delivery can be unavailable in a remote browser. */
                }
              }
            }
          },
          { immediate: true },
        );
      },
      { immediate: true },
    );
    const entry: WatchedEnvironment = {
      previous: new Map(),
      restingSideChats: new Map(),
      reconnecting: false,
      autoMergeOutcomesInitialized: false,
      announcedAutoMergeOutcomes: new Set(),
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, gateKind) => {
        const state = entry.previous.get(threadId);
        if (!state) return;
        // A run that ended on blocked tool calls alerts like a finished one, but asks for the user.
        const kind = hasUnseenPermissionDenial(state.thread) ? "input" : gateKind;
        void getMessages().then((m) => {
          if (watched.get(environmentId) !== entry) return;
          const current = entry.previous.get(threadId);
          if (current && visitedAtMs(current.thread) <= visitedAtMs(state.thread)) {
            present(environmentId, state, kind, m);
          }
        });
      }),
    };
    let stopApprovalAlerts = () => {};
    let approvalAlertsInitialized = false;
    let approvalAlertsEnabled = false;
    const announcedApprovalRecords = new Set<string>();
    const unsubscribeApprovalConfig = registry.subscribe(
      serverEnvironment.configValueAtom(environmentId),
      (config) => {
        const nextEnabled =
          config?.environment.capabilities.daxiangApprovalMonitor === true &&
          isMeituanServiceEnabled(config.settings, "daxiang") &&
          config.settings.daxiang.approvalMonitor.enabled;
        if (nextEnabled === approvalAlertsEnabled) return;
        approvalAlertsEnabled = nextEnabled;
        stopApprovalAlerts();
        stopApprovalAlerts = () => {};
        if (!nextEnabled) {
          approvalAlertsInitialized = false;
          return;
        }
        stopApprovalAlerts = registry.subscribe(
          serverEnvironment.daxiangApproval({ environmentId, input: {} }),
          (result) => {
            const snapshot = AsyncResult.getOrElse(result, () => null);
            if (!snapshot || snapshot.status === "disabled") return;
            if (!approvalAlertsInitialized) {
              approvalAlertsInitialized = true;
              for (const record of snapshot.records) {
                boundedAdd(announcedApprovalRecords, `${record.id}:${record.outcome}`, 1000);
              }
              return;
            }
            for (const record of snapshot.records) {
              if (announcedApprovalRecords.has(`${record.id}:${record.outcome}`)) continue;
              boundedAdd(announcedApprovalRecords, `${record.id}:${record.outcome}`, 1000);
              if (record.outcome === "skipped") continue;
              const settings = getClientSettings();
              const messageKey =
                record.outcome === "approved"
                  ? "Approval completed"
                  : record.outcome === "failed"
                    ? "Approval failed"
                    : "Approval needs attention";
              const title = translateUi(settings.uiLanguage, messageKey);
              const description = record.detail
                ? `${record.title} · ${record.detail}`
                : record.title;
              const open = () => void readLocalApi()?.shell.openExternal(record.url);
              if (settings.inAppNotificationsEnabled)
                toastManager.add({
                  type: record.outcome === "approved" ? "success" : "warning",
                  title,
                  description,
                  actionProps: {
                    children: translateUi(settings.uiLanguage, "Open"),
                    onClick: open,
                  },
                });
              if (
                hasDesktopNotifications(settings.notificationMode) &&
                typeof Notification !== "undefined" &&
                Notification.permission === "granted" &&
                document.visibilityState !== "visible"
              ) {
                try {
                  const notification = new Notification(title, {
                    body: description,
                    tag: `approval:${environmentId}:${record.id}`,
                    silent: true,
                  });
                  notification.addEventListener("click", open);
                } catch {
                  /* Notification delivery can be unavailable in a remote browser. */
                }
              }
            }
          },
          { immediate: true },
        );
      },
      { immediate: true },
    );
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeDeliveryConfig();
      stopDeliveryAlerts();
      unsubscribeApprovalConfig();
      stopApprovalAlerts();
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncCommandNotifications = commandNotifications(registry, router, activeThread);
  const syncEnvironments = () => {
    syncCommandNotifications(registry.get(environmentSummaries.environmentIdsAtom));
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = badged.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
      window.addEventListener("focus", clearPending);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearPending);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const uiState = useUiStateStore.getState();
    excludedEnvironmentIds = resolveActiveExcludedEnvironmentIds(
      uiState.sidebarExcludedEnvironmentIds,
      registry.get(environmentSummaries.environmentIdsAtom),
    );
    const allProjects = registry.get(environmentProjects.projectsAtom);
    const groups = buildSidebarProjectSnapshots(
      {
        projects: allProjects.filter((project) => !isMultiRootProject(project)),
        excludedEnvironmentIds,
        settings,
        groupScratchProjects: true,
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      mSource,
    );
    const scope = resolveSidebarProjectScope({
      groups,
      allProjects,
      keys: uiState.sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    matchesProjectScope = scope.matchesThread;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useUiStateStore.subscribe((state, previous) => {
    if (
      state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys ||
      state.sidebarExcludedEnvironmentIds !== previous.sidebarExcludedEnvironmentIds
    )
      syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncProjectScope();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadNotifications);
  const unsubscribePanel = useRightPanelStore.subscribe((state, previous) => {
    if (state.byThreadKey === previous.byThreadKey) return;
    if (activePanelThreadId() !== activePanelThreadId(previous.byThreadKey)) {
      closePanelThreadNotifications();
    }
  });
  onSettings();

  return () => {
    syncCommandNotifications([]);
    unsubscribeSettings();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    unsubscribePanel();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
