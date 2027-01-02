import { useAtomValue } from "@effect/atom-react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { formatBotInboxSummary } from "@t3tools/client-runtime/bot-inbox";
import { partitionBotLedgerItems } from "@t3tools/client-runtime/bot-ledger";
import { workItemBlockedByVerification } from "@t3tools/client-runtime/work-item";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ThreadId,
  type UploadChatAttachment,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleIcon,
  CornerDownLeftIcon,
  GitBranchIcon,
  ListIcon,
  PictureInPicture2Icon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { DEFAULT_BOT_NAME_MSG, isBotThread, listBotTargets, localizedBotName } from "../../lib/bot";
import { buildBotWorkItemPrompt, queueBotHandoff } from "../../lib/botHandoff";
import { useGlobalEnvironmentFilter } from "../../lib/globalEnvironmentFilter";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn, newMessageId, randomUUID } from "../../lib/utils";
import { useNativeTitlebarHeight } from "../../lib/windowControlsOverlay";
import { isSensitiveBranchName } from "../../privacy/privacyMode";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import {
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadPopoutsSupported } from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useEnvironmentFilterLabel } from "../sidebar/SidebarEnvironmentFilter";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { usePortalContainer } from "../ui/portal-container";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { botQuickInvokeDraftKey } from "@t3tools/client-runtime/bot-quick-invoke-drafts";
import {
  closeBotAmbientSheet,
  setBotAmbientTab,
  useBotAmbientState,
  type BotAmbientTab,
} from "./botAmbientStore";
import {
  clearBotQuickInvokeDraft,
  setBotQuickInvokeDraft,
  useBotQuickInvokeDraft,
} from "./botQuickInvokeDraftStore";
import {
  BOT_ACTIVE_ROW_DOT_CLASS,
  BotEnvironmentTag,
  collectExistingBotLaneKeys,
  deriveBotSupervisedThreadRows,
  formatBotSupervisedThreadStatusLabel,
  indexDecisionStreamEntries,
  resolveBotInboxItemMetadata,
  workItemsByEnvironmentIdsAtom,
} from "./botBriefShared";
import { BotDecisionItem, BotSettledReceiptRow, decisionDotClass } from "./BotDecisionItem";
import { BotHandoffImageStrip, useBotHandoffImages } from "./BotHandoffImages";
import { BotPetIcon } from "./BotPetIcon";
import {
  applyAmbientSessionSelection,
  buildAmbientBotRoutedPrompt,
  groupAmbientTargetsByEnvironment,
  resolveAmbientReplyRoute,
  type AmbientReplyTarget,
} from "./botSuperAgent.logic";
import {
  useAllEnvironmentsBotData,
  type BotEnvironmentOverviewEntry,
} from "./useAllEnvironmentsBotData";
import {
  buildDecisionStreamEntries,
  useMultiEnvBotInboxActions,
} from "./useMultiEnvBotInboxActions";

const BOT_AMBIENT_ESC_DISMISSED_KEY = "t3code:bot-ambient-esc-dismissed:v1";
const BOT_AMBIENT_VIEW_MODE_KEY = "t3code:bot-ambient-view-mode:v1";
const BOT_AMBIENT_ARROW_NAV_USED_KEY = "t3code:bot-ambient-arrow-nav-used:v1";

const AmbientViewModeSchema = Schema.Literals(["single", "list"]);

interface AmbientEnvironmentPermissions {
  readonly canOperate: boolean;
  readonly canEnsureBot: boolean;
  readonly canCreateTodo: boolean;
  readonly canCompleteTodo: boolean;
}

const NO_AMBIENT_PERMS: AmbientEnvironmentPermissions = {
  canOperate: false,
  canEnsureBot: false,
  canCreateTodo: false,
  canCompleteTodo: false,
};

const ambientPermissionsByEnvironmentIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyMap<EnvironmentId, AmbientEnvironmentPermissions> => {
    const map = new Map<EnvironmentId, AmbientEnvironmentPermissions>();
    for (const environmentId of ids) {
      const sessionState = get(environmentSession.sessionStateAtom(environmentId));
      map.set(environmentId, {
        canOperate: sessionHasScope(sessionState, AuthOrchestrationOperateScope),
        canEnsureBot: get(serverEnvironment.ensureBot.permissionAtom(environmentId)),
        canCreateTodo: get(serverEnvironment.mutateWorkItem.permissionAtom(environmentId)),
        canCompleteTodo: get(
          serverEnvironment.mutateWorkItem.permissionAtom(environmentId, {
            type: "complete_todo",
          }),
        ),
      });
    }
    return map;
  }).pipe(Atom.withLabel(`web-bot:ambient-permissions:${idsKey}`));
});

interface AmbientTodoEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly botName: string;
  readonly projectTitle: string | null;
  readonly item: WorkItemSummary;
}

function launchBotCompanionPopout(): void {
  void import("./BotCompanionPopout").then((mod) => mod.openBotCompanionPopout());
}

function isInteractiveKeyboardTarget(target: EventTarget | null): boolean {
  if (!isElementOfAnyWindow(target)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]',
    ) !== null
  );
}

function ambientThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

function findActiveAtMentionToken(
  text: string,
  caretIndex: number,
): { readonly start: number; readonly query: string } | null {
  const before = text.slice(0, caretIndex);
  const match = before.match(/(?:^|\s)(@[^\s@]*)$/);
  if (!match) return null;
  const token = match[1];
  if (token === undefined) return null;
  return {
    start: caretIndex - token.length,
    query: token.slice(1),
  };
}

async function fileToDataUrl(file: File): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  });
}

async function imagesToUploadAttachments(
  images: ReadonlyArray<ComposerImageAttachment>,
): Promise<ReadonlyArray<UploadChatAttachment>> {
  if (images.length === 0) return [];
  const uploads: UploadChatAttachment[] = [];
  for (const image of images) {
    const dataUrl = await fileToDataUrl(image.file);
    uploads.push({
      type: "image",
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl,
    });
  }
  return uploads;
}

/**
 * Global floating Bot sheet mounted above all coding routes. Keeps `DialogPrimitive.Root`
 * mounted so Base UI restores `finalFocus` cleanly to the composer and runs exit transitions,
 * while portal content (and all Bot subscriptions) only mounts while open.
 */
export function BotAmbientSheet() {
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const ambient = useBotAmbientState();
  const [, setEscDismissed] = useLocalStorage(BOT_AMBIENT_ESC_DISMISSED_KEY, false, Schema.Boolean);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const viewportStyle: CSSProperties = {
    paddingTop: `max(1.5rem, ${nativeTitlebarHeight + 12}px)`,
    paddingBottom: `max(1.5rem, ${nativeTitlebarHeight + 12}px)`,
  };

  return (
    <DialogPrimitive.Root
      open={ambient.open}
      onOpenChange={(open, eventDetails) => {
        if (!open) {
          if (
            eventDetails.reason === "escape-key" &&
            (eventDetails.event.isComposing || eventDetails.event.keyCode === 229)
          ) {
            eventDetails.cancel();
            return;
          }
          if (eventDetails.reason === "escape-key") {
            setEscDismissed(true);
          }
          closeBotAmbientSheet();
        }
      }}
    >
      <DialogPrimitive.Portal container={portalContainer}>
        <DialogPrimitive.Backdrop
          forceRender
          data-bot-ambient-backdrop
          className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
        />
        <DialogPrimitive.Viewport
          style={viewportStyle}
          className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center justify-center px-4 [-webkit-app-region:no-drag]"
        >
          <DialogPrimitive.Popup
            data-bot-ambient-sheet
            initialFocus={inputRef}
            className="dialog-glass pointer-events-auto flex max-h-[min(80vh,44rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border text-popover-foreground outline-none transition-[opacity,transform] duration-150 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
          >
            <DialogPrimitive.Title className="sr-only">
              {gt`Bot floating panel`}
            </DialogPrimitive.Title>
            <BotAmbientPanelContent
              mode="sheet"
              inputRef={inputRef}
              onClose={closeBotAmbientSheet}
            />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function AmbientEnvironmentSwitcher(props: {
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly pendingCountByEnvironmentId: ReadonlyMap<EnvironmentId, number>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onChange: (excludedIds: ReadonlySet<EnvironmentId>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const {
    selected,
    filtered,
    label: environmentLabel,
  } = useEnvironmentFilterLabel(props.environments, props.excludedEnvironmentIds);
  const totalCount = props.environments.length;
  if (totalCount === 0) return null;

  const selectedCount = selected.length;
  const allSelected = selectedCount === totalCount;
  const onlineCount = props.environments.filter((environment) =>
    props.connectedEnvironmentIds.has(environment.environmentId),
  ).length;
  const offlineCount = totalCount - onlineCount;
  const onlineSummaryDotClass =
    onlineCount === totalCount ? "bg-success" : onlineCount > 0 ? "bg-warning" : "bg-destructive";
  const onlineSummaryTextClass =
    onlineCount === totalCount
      ? "text-muted-foreground"
      : onlineCount > 0
        ? "text-warning-foreground"
        : "text-destructive-foreground";

  const triggerMachineKind: EnvironmentMachineKind =
    selected.length === 1
      ? (props.machineByEnvironmentId.get(selected[0]!.environmentId) ?? "server")
      : "server";

  const soloEnvironment = (targetId: EnvironmentId) => {
    const next = new Set(
      props.environments
        .filter((environment) => environment.environmentId !== targetId)
        .map((environment) => environment.environmentId),
    );
    props.onChange(next);
  };

  return (
    <div className="flex min-w-0 items-center gap-2">
      {totalCount > 1 || filtered ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                data-bot-ambient-env-switcher=""
                aria-label={gt`Switch environments`}
              />
            }
          >
            <EnvironmentMachineIcon
              aria-hidden
              kind={triggerMachineKind}
              strokeWidth={1.5}
              className="size-3 shrink-0 text-muted-foreground"
            />
            <span data-privacy="project" className="max-w-28 truncate">
              {environmentLabel}
            </span>
            <ChevronDownIcon aria-hidden strokeWidth={1.5} className="size-3 shrink-0 opacity-70" />
          </PopoverTrigger>
          <PopoverPopup
            side="bottom"
            align="start"
            sideOffset={6}
            padding="none"
            radius="xl"
            className="w-64 overflow-hidden"
          >
            <div className="flex flex-col gap-1 p-1.5">
              <div className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="text-xs font-medium text-foreground">{gt`Environments`}</span>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium tabular-nums",
                    onlineSummaryTextClass,
                  )}
                >
                  <span
                    aria-hidden
                    className={cn("size-1.5 rounded-full", onlineSummaryDotClass)}
                  />
                  <span>{gt`${{ online: onlineCount }}/${{ total: totalCount }} online`}</span>
                </span>
              </div>
              <div
                id={listId}
                role="group"
                aria-label={gt`Filter environments`}
                className="flex max-h-64 flex-col gap-0.5 overflow-y-auto"
              >
                <label className="flex min-h-7 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent">
                  <Checkbox
                    aria-label={gt`All environments`}
                    checked={allSelected}
                    indeterminate={!allSelected && selectedCount > 0}
                    onCheckedChange={(checked) =>
                      props.onChange(
                        checked
                          ? new Set()
                          : new Set(
                              props.environments.map((environment) => environment.environmentId),
                            ),
                      )
                    }
                  />
                  <span className="min-w-0 flex-1 truncate">{gt`All environments`}</span>
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums"
                  >
                    {totalCount}
                  </span>
                </label>
                {props.environments.map((environment) => {
                  const connected = props.connectedEnvironmentIds.has(environment.environmentId);
                  const checked = !props.excludedEnvironmentIds.has(environment.environmentId);
                  const isOnlySelected = checked && selectedCount === 1;
                  const canSolo = totalCount > 1 && !isOnlySelected;
                  const pendingCount =
                    props.pendingCountByEnvironmentId.get(environment.environmentId) ?? 0;
                  return (
                    <div
                      key={environment.environmentId}
                      data-environment-connected={connected ? "true" : "false"}
                      className="group/env-row flex min-h-7 items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors hover:bg-accent"
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                        <Checkbox
                          aria-label={environment.label}
                          checked={checked}
                          onCheckedChange={(nextChecked) => {
                            const liveIds = new Set(
                              props.environments.map((item) => item.environmentId),
                            );
                            const next = new Set(
                              [...props.excludedEnvironmentIds].filter((id) => liveIds.has(id)),
                            );
                            if (nextChecked) next.delete(environment.environmentId);
                            else next.add(environment.environmentId);
                            props.onChange(next);
                          }}
                        />
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={
                            props.machineByEnvironmentId.get(environment.environmentId) ?? "server"
                          }
                          className={cn(
                            "size-3.5 shrink-0 text-muted-foreground",
                            !connected && "opacity-60",
                          )}
                        />
                        <span
                          data-privacy="project"
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            !connected && "text-muted-foreground",
                          )}
                        >
                          {environment.label}
                        </span>
                      </label>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <div className="pointer-fine:grid pointer-fine:items-center pointer-fine:justify-items-end pointer-coarse:inline-flex pointer-coarse:items-center pointer-coarse:gap-1.5">
                          <span
                            className={cn(
                              "pointer-fine:col-start-1 pointer-fine:row-start-1 inline-flex shrink-0 items-center gap-1 transition-opacity",
                              canSolo &&
                                "pointer-fine:group-hover/env-row:opacity-0 pointer-fine:group-focus-within/env-row:opacity-0",
                            )}
                          >
                            {pendingCount > 0 ? (
                              <span className="rounded bg-muted px-1 text-2xs font-medium text-foreground/80 tabular-nums">
                                {pendingCount}
                              </span>
                            ) : environment.environmentId === props.primaryEnvironmentId ? (
                              <span className="text-2xs text-muted-foreground">{gt`This machine`}</span>
                            ) : !connected ? (
                              <span className="text-2xs text-destructive-foreground">{gt`Offline`}</span>
                            ) : null}
                          </span>
                          {canSolo ? (
                            <button
                              type="button"
                              aria-label={gt`Only ${{ environment: environment.label }}`}
                              onClick={() => soloEnvironment(environment.environmentId)}
                              className="pointer-fine:col-start-1 pointer-fine:row-start-1 pointer-events-none cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium text-muted-foreground opacity-0 transition-opacity outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/env-row:pointer-events-auto group-hover/env-row:opacity-100 group-focus-within/env-row:pointer-events-auto group-focus-within/env-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
                            >
                              {gt`Only`}
                            </button>
                          ) : null}
                        </div>
                        <ConnectionStatusDot
                          dotClassName={connected ? "bg-success" : "bg-destructive"}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      ) : (
        <BotEnvironmentTag
          label={props.environments[0]!.label}
          machineKind={
            props.machineByEnvironmentId.get(props.environments[0]!.environmentId) ?? "server"
          }
          size="sm"
        />
      )}

      <span
        data-bot-ambient-env-status=""
        className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums"
      >
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="size-1.5 rounded-full bg-success" />
          <span>{gt`${{ count: onlineCount }} online`}</span>
        </span>
        {offlineCount > 0 ? (
          <>
            <span aria-hidden className="text-muted-foreground/45">
              ·
            </span>
            <span className="inline-flex items-center gap-1 text-destructive-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-destructive" />
              <span>{gt`${{ count: offlineCount }} offline`}</span>
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

export function BotAmbientPanelContent({
  mode,
  inputRef: externalInputRef,
  onClose,
}: {
  readonly mode: "sheet" | "companion";
  readonly inputRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const nowMs = Date.parse(useNowMinute());

  const ambient = useBotAmbientState();
  const { shownTarget } = useShownThreadRouteTarget();
  const currentThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const currentThreadShell = useQuietThreadShell(currentThreadRef);
  const visibleThreads = useQuietThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const delegatedUnderParent = useDelegatedUnderParent();

  const { environments: allEnvironments } = useEnvironments();
  const connectedEnvironmentIdsList = useConnectedEnvironmentIds();
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIdsList);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machineByEnvironmentId = useEnvironmentMachines();
  const knownEnvironmentIds = [
    ...new Set([
      ...allEnvironments.map((environment) => environment.environmentId),
      ...connectedEnvironmentIdsList,
    ]),
  ];
  const globalEnvironmentFilter = useGlobalEnvironmentFilter(knownEnvironmentIds);
  const allBotTargets = listBotTargets({
    connectedEnvironmentIds: connectedEnvironmentIdsList,
    serverConfigs,
  });

  const currentProject =
    currentThreadShell !== null
      ? (projects.find(
          (project) =>
            project.environmentId === currentThreadShell.environmentId &&
            project.id === currentThreadShell.projectId &&
            !project.isScratch,
        ) ?? null)
      : null;

  const isCurrentBotThread =
    currentThreadShell !== null && isBotThread(currentThreadShell, serverConfigs);
  const liveContext =
    currentThreadShell !== null && !isCurrentBotThread
      ? {
          environmentId: currentThreadShell.environmentId,
          threadId: currentThreadShell.id,
          projectId: currentProject?.id ?? null,
          projectTitle: currentProject?.title ?? null,
          branch: currentThreadShell.branch?.trim() || null,
          threadTitle: currentThreadShell.title,
        }
      : null;

  const [celebrating, setCelebrating] = useState(false);
  const celebrateTimerRef = useRef<number | null>(null);
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = externalInputRef ?? localInputRef;
  const [escDismissed] = useLocalStorage(BOT_AMBIENT_ESC_DISMISSED_KEY, false, Schema.Boolean);
  const [arrowNavUsed, setArrowNavUsed] = useLocalStorage(
    BOT_AMBIENT_ARROW_NAV_USED_KEY,
    false,
    Schema.Boolean,
  );
  const [viewMode, setViewMode] = useLocalStorage(
    BOT_AMBIENT_VIEW_MODE_KEY,
    "single",
    AmbientViewModeSchema,
  );
  const draftKey = useComposerDraftStore((store) => {
    if (shownTarget?.kind === "server") {
      return botQuickInvokeDraftKey(shownTarget.threadRef);
    }
    if (shownTarget?.kind === "draft") {
      const session = store.getDraftSession(shownTarget.draftId);
      if (session !== null) {
        return botQuickInvokeDraftKey(
          session.promotedTo ?? {
            environmentId: session.environmentId,
            threadId: session.threadId,
          },
        );
      }
      const redirect = store.getPromotedDraftRedirect(shownTarget.draftId);
      return redirect !== null
        ? botQuickInvokeDraftKey(redirect)
        : botQuickInvokeDraftKey({ draftId: shownTarget.draftId });
    }
    return botQuickInvokeDraftKey({});
  });
  const draft = useBotQuickInvokeDraft(draftKey);
  const [lastDraftKey, setLastDraftKey] = useState(draftKey);
  const [caretIndex, setCaretIndex] = useState(draft.length);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  if (lastDraftKey !== draftKey) {
    setLastDraftKey(draftKey);
    setCaretIndex(draft.length);
    setMentionDismissedAt(null);
  }
  const [submittingReply, setSubmittingReply] = useState(false);
  const [contextDetached, setContextDetached] = useState(false);
  const [singleItemKey, setSingleItemKey] = useState<string | null>(null);
  const [selectionState, setSelectionState] = useState<{
    readonly keys: readonly string[];
    readonly anchorKey: string | null;
    readonly cleared: boolean;
  }>({ keys: [], anchorKey: null, cleared: false });
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [newTodoText, setNewTodoText] = useState("");
  const [busyTodoKey, setBusyTodoKey] = useState<string | null>(null);

  const isCompanion = mode === "companion";
  const prepareForNavigation = () => {
    if (isCompanion) {
      void window.desktopBridge?.revealWindow();
    } else {
      onClose();
    }
  };

  const botData = useAllEnvironmentsBotData({
    preferredEnvironmentId: liveContext?.environmentId ?? undefined,
    celebrating,
  });

  const handoffImages = useBotHandoffImages({
    enableWindowPaste: botData.targets.length > 0,
    focusInputRef: inputRef,
  });

  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, { reportFailure: false });

  const filteredTargets = botData.targets;
  const dispatchTarget: BotEnvironmentOverviewEntry | null =
    (liveContext?.environmentId !== undefined
      ? filteredTargets.find((target) => target.environmentId === liveContext.environmentId)
      : undefined) ??
    botData.activeTarget ??
    filteredTargets[0] ??
    null;

  const environmentIds = filteredTargets.map((target) => target.environmentId);
  const sortedEnvIdsKey = environmentIdsKey([...new Set(environmentIds)].toSorted());
  const workItemsByEnvironment = useAtomValue(workItemsByEnvironmentIdsAtom(sortedEnvIdsKey));
  const ambientPermsByEnv = useAtomValue(ambientPermissionsByEnvironmentIdsAtom(sortedEnvIdsKey));

  const filteredNeedsYou = botData.aggregated.needsYou;
  const filteredUpdates = botData.aggregated.updates;

  const actions = useMultiEnvBotInboxActions({
    environmentIds,
    activeItems: filteredNeedsYou,
    onRefreshEnvironment: botData.refreshEnvironment,
    onNavigateStart: prepareForNavigation,
    onActionSettled: () => {
      if (filteredNeedsYou.length <= 1) {
        setCelebrating(true);
        if (celebrateTimerRef.current !== null) {
          window.clearTimeout(celebrateTimerRef.current);
        }
        celebrateTimerRef.current = window.setTimeout(() => {
          celebrateTimerRef.current = null;
          setCelebrating(false);
        }, 2000);
      }
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief post-clear celebration timer on unmount
  useEffect(
    () => () => {
      if (celebrateTimerRef.current !== null) {
        window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = null;
      }
    },
    [],
  );

  const decisionEntries = buildDecisionStreamEntries(
    filteredNeedsYou,
    actions.settledReceipts,
    actions.receiptsByKey,
  );
  const {
    indexedEntries: indexedDecisionEntries,
    pendingEntries: visiblePendingEntries,
    pendingCount,
  } = indexDecisionStreamEntries(decisionEntries);

  const existingLaneKeys = collectExistingBotLaneKeys(filteredTargets);
  const activeThreadRows = deriveBotSupervisedThreadRows({
    targets: filteredTargets,
    visibleThreads,
    projects,
    delegatedUnderParent,
  });

  const targetByEnvId = new Map(filteredTargets.map((target) => [target.environmentId, target]));
  const machineKindByEnvId = new Map<EnvironmentId, EnvironmentMachineKind>(machineByEnvironmentId);
  for (const target of filteredTargets) {
    machineKindByEnvId.set(target.environmentId, target.machineKind);
  }
  const pendingCountByEnvId = new Map<EnvironmentId, number>();
  for (const [envId, summary] of botData.aggregated.byEnvironment) {
    pendingCountByEnvId.set(envId, summary.pendingCount);
  }

  // Aggregate personal todos across all visible filtered environments.
  const todos: AmbientTodoEntry[] = [];
  for (const target of filteredTargets) {
    const items = workItemsByEnvironment.get(target.environmentId);
    if (items === undefined || items.length === 0) continue;
    const partition = partitionBotLedgerItems(items, { nowMs, includeHistory: false });
    for (const todo of partition.todos) {
      const project =
        todo.projectId !== undefined
          ? projects.find(
              (candidate) =>
                candidate.environmentId === target.environmentId &&
                candidate.id === todo.projectId &&
                !candidate.isScratch,
            )
          : undefined;
      todos.push({
        key: `${target.environmentId}:${todo.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        machineKind: target.machineKind,
        botName: target.botName,
        projectTitle: project?.title ?? null,
        item: todo,
      });
    }
  }
  todos.sort((left, right) => Date.parse(right.item.updatedAt) - Date.parse(left.item.updatedAt));

  // Build replyable session targets across decisions & active supervised threads.
  const replyTargetByKey = new Map<string, AmbientReplyTarget>();
  const decisionOrderedThreadKeys: string[] = [];
  const decisionThreadKeyByEntryKey = new Map<string, string>();
  for (const entry of visiblePendingEntries) {
    const { item, environmentId, environmentLabel } = entry.scopedItem;
    const replyThreadId =
      item.kind === "approval" || item.kind === "user_input"
        ? (item.requestThreadId ?? item.targetThreadId)
        : item.targetThreadId;
    if (replyThreadId === null) continue;
    const threadKey = ambientThreadKey(environmentId, replyThreadId);
    decisionThreadKeyByEntryKey.set(entry.key, threadKey);
    if (!decisionOrderedThreadKeys.includes(threadKey)) {
      decisionOrderedThreadKeys.push(threadKey);
    }
    if (!replyTargetByKey.has(threadKey)) {
      const meta = resolveBotInboxItemMetadata({
        environmentId,
        targetThreadId: item.targetThreadId,
        deliveryProjectId: item.delivery?.projectId,
        item,
        visibleThreads,
        projects,
      });
      const envTarget = targetByEnvId.get(environmentId);
      replyTargetByKey.set(threadKey, {
        key: threadKey,
        environmentId,
        environmentLabel,
        machineKind: envTarget?.machineKind ?? machineKindByEnvId.get(environmentId) ?? "server",
        botName: envTarget?.botName ?? m(DEFAULT_BOT_NAME_MSG),
        threadId: replyThreadId,
        title: item.targetTitle,
        projectTitle: meta.projectTitle,
      });
    }
  }

  const activeOrderedThreadKeys: string[] = [];
  for (const row of activeThreadRows) {
    const threadKey = ambientThreadKey(row.environmentId, row.threadId);
    activeOrderedThreadKeys.push(threadKey);
    if (!replyTargetByKey.has(threadKey)) {
      const envTarget = targetByEnvId.get(row.environmentId);
      replyTargetByKey.set(threadKey, {
        key: threadKey,
        environmentId: row.environmentId,
        environmentLabel: row.environmentLabel,
        machineKind: row.environmentMachineKind,
        botName: envTarget?.botName ?? m(DEFAULT_BOT_NAME_MSG),
        threadId: row.threadId,
        title: row.title,
        projectTitle: row.projectTitle,
      });
    }
  }

  // Resolve current single-item focus index safely without effects.
  const currentSingleIndex =
    visiblePendingEntries.length === 0
      ? -1
      : singleItemKey !== null
        ? Math.max(
            0,
            visiblePendingEntries.findIndex((entry) => entry.key === singleItemKey),
          )
        : 0;
  const activeSingleEntry =
    currentSingleIndex >= 0 ? (visiblePendingEntries[currentSingleIndex] ?? null) : null;

  const validExplicitKeys = selectionState.keys.filter((key) => replyTargetByKey.has(key));
  const autoSingleKey =
    ambient.activeTab === "decisions" && activeSingleEntry !== null
      ? (decisionThreadKeyByEntryKey.get(activeSingleEntry.key) ?? null)
      : null;
  const effectiveSelectedKeys =
    validExplicitKeys.length > 0
      ? validExplicitKeys
      : selectionState.cleared
        ? []
        : autoSingleKey !== null
          ? [autoSingleKey]
          : [];
  const effectiveSelectedKeySet = new Set(effectiveSelectedKeys);
  const effectiveSelectedTargets = effectiveSelectedKeys
    .map((key) => replyTargetByKey.get(key))
    .filter((target): target is AmbientReplyTarget => target !== undefined);

  const stepSingleItem = (delta: number, viaKeyboard = false) => {
    if (visiblePendingEntries.length <= 1) return;
    const nextIndex = Math.max(
      0,
      Math.min(visiblePendingEntries.length - 1, currentSingleIndex + delta),
    );
    const nextEntry = visiblePendingEntries[nextIndex];
    if (nextEntry === undefined) return;
    if (viaKeyboard && !arrowNavUsed) {
      setArrowNavUsed(true);
    }
    setSingleItemKey(nextEntry.key);
    actions.guardOnItemSwitch();
    // When not actively multi-selecting multiple sessions, follow the viewed item.
    if (validExplicitKeys.length <= 1) {
      const nextThreadKey = decisionThreadKeyByEntryKey.get(nextEntry.key) ?? null;
      setSelectionState({
        keys: nextThreadKey !== null ? [nextThreadKey] : [],
        anchorKey: nextThreadKey,
        cleared: false,
      });
    }
  };

  const jumpToSingleItem = (
    targetIndex: number,
    event?: ReactMouseEvent<HTMLElement> | undefined,
  ) => {
    const nextEntry = visiblePendingEntries[targetIndex];
    if (nextEntry === undefined) return;
    setSingleItemKey(nextEntry.key);
    actions.guardOnItemSwitch();
    const nextThreadKey = decisionThreadKeyByEntryKey.get(nextEntry.key) ?? null;
    if (nextThreadKey === null) return;
    if (event !== undefined && (event.shiftKey || event.metaKey || event.ctrlKey)) {
      const next = applyAmbientSessionSelection({
        orderedKeys: decisionOrderedThreadKeys,
        currentSelectedKeys: effectiveSelectedKeys,
        anchorKey: selectionState.anchorKey ?? effectiveSelectedKeys.at(-1) ?? null,
        clickedKey: nextThreadKey,
        shiftKey: event.shiftKey,
        toggleKey: event.metaKey || event.ctrlKey,
      });
      setSelectionState({
        keys: next.selectedKeys,
        anchorKey: next.anchorKey,
        cleared: next.selectedKeys.length === 0,
      });
      return;
    }
    if (validExplicitKeys.length <= 1) {
      setSelectionState({
        keys: [nextThreadKey],
        anchorKey: nextThreadKey,
        cleared: false,
      });
    }
  };

  const togglePinCurrentInMultiSelect = (threadKey: string) => {
    const alreadySelected = effectiveSelectedKeySet.has(threadKey);
    if (alreadySelected) {
      if (effectiveSelectedKeys.length > 1) {
        removeSelectedTarget(threadKey);
        return;
      }
      // Pin this session and include the next pending replyable item to start multi-select.
      const nextIndex = (currentSingleIndex + 1) % visiblePendingEntries.length;
      const nextEntry = visiblePendingEntries[nextIndex];
      const nextThreadKey =
        nextEntry !== undefined ? (decisionThreadKeyByEntryKey.get(nextEntry.key) ?? null) : null;
      if (nextEntry !== undefined && nextThreadKey !== null && nextThreadKey !== threadKey) {
        setSingleItemKey(nextEntry.key);
        setSelectionState({
          keys: [threadKey, nextThreadKey],
          anchorKey: threadKey,
          cleared: false,
        });
      }
      return;
    }
    setSelectionState({
      keys: [...effectiveSelectedKeys, threadKey],
      anchorKey: threadKey,
      cleared: false,
    });
  };

  // Safe ArrowLeft/ArrowRight & j/k navigation across pending items when the composer is not focused.
  const pendingKeysSignature = visiblePendingEntries.map((entry) => entry.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches keyboard navigation on the owner window while the decisions tab is visible
  useEffect(() => {
    if (ambient.activeTab !== "decisions") return;
    const keys = pendingKeysSignature === "" ? [] : pendingKeysSignature.split("\n");
    if (keys.length <= 1) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isInteractiveKeyboardTarget(event.target)
      ) {
        return;
      }
      const isNext =
        event.key === "ArrowRight" ||
        event.key === "j" ||
        (viewMode === "list" && event.key === "ArrowDown");
      const isPrev =
        event.key === "ArrowLeft" ||
        event.key === "k" ||
        (viewMode === "list" && event.key === "ArrowUp");
      if (!isNext && !isPrev) return;
      const currentIdx = Math.max(0, singleItemKey !== null ? keys.indexOf(singleItemKey) : 0);
      const nextIdx = Math.max(0, Math.min(keys.length - 1, currentIdx + (isNext ? 1 : -1)));
      const nextKey = keys[nextIdx];
      if (nextKey !== undefined && nextKey !== singleItemKey) {
        event.preventDefault();
        if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !arrowNavUsed) {
          setArrowNavUsed(true);
        }
        setSingleItemKey(nextKey);
        actions.guardOnItemSwitch();
      }
    };
    ownerWindow.addEventListener("keydown", handleKeyDown);
    return () => ownerWindow.removeEventListener("keydown", handleKeyDown);
  }, [
    actions,
    ambient.activeTab,
    arrowNavUsed,
    ownerWindow,
    pendingKeysSignature,
    setArrowNavUsed,
    singleItemKey,
    viewMode,
  ]);

  const handleSelectSession = (
    orderedKeys: readonly string[],
    threadKey: string,
    event: ReactMouseEvent<HTMLElement>,
    decisionEntryKey?: string,
  ) => {
    if (decisionEntryKey !== undefined) {
      setSingleItemKey(decisionEntryKey);
      actions.guardOnItemSwitch();
    }
    const next = applyAmbientSessionSelection({
      orderedKeys,
      currentSelectedKeys: effectiveSelectedKeys,
      anchorKey: selectionState.anchorKey ?? effectiveSelectedKeys.at(-1) ?? null,
      clickedKey: threadKey,
      shiftKey: event.shiftKey,
      toggleKey: event.metaKey || event.ctrlKey,
    });
    setSelectionState({
      keys: next.selectedKeys,
      anchorKey: next.anchorKey,
      cleared: next.selectedKeys.length === 0,
    });
  };

  const removeSelectedTarget = (keyToRemove: string) => {
    const next = effectiveSelectedKeys.filter((key) => key !== keyToRemove);
    setSelectionState({
      keys: next,
      anchorKey: next.at(-1) ?? null,
      cleared: next.length === 0,
    });
  };

  const clearSelectedTargets = () => {
    setSelectionState({ keys: [], anchorKey: null, cleared: true });
  };

  const showEnvironmentMeta = allEnvironments.length > 1 || filteredTargets.length > 1;
  const primaryBotName =
    dispatchTarget?.botName ??
    botData.activeTarget?.botName ??
    localizedBotName(allBotTargets[0]?.settings.botName, m);
  const knownBotNames = [
    ...new Set([primaryBotName, ...filteredTargets.map((target) => target.botName)]),
  ];

  const replyRoute = resolveAmbientReplyRoute({
    text: draft,
    selectedTargets: effectiveSelectedTargets,
    knownBotNames,
    fallbackBotTarget:
      dispatchTarget !== null
        ? {
            environmentId: dispatchTarget.environmentId,
            environmentLabel: dispatchTarget.label,
            machineKind: dispatchTarget.machineKind,
            botName: dispatchTarget.botName,
          }
        : null,
  });

  const effectiveCaretIndex = Math.min(caretIndex, draft.length);
  const activeAtToken = findActiveAtMentionToken(draft, effectiveCaretIndex);
  const mentionCandidate =
    activeAtToken !== null &&
    mentionDismissedAt !== activeAtToken.start &&
    (activeAtToken.query === "" ||
      primaryBotName.toLowerCase().includes(activeAtToken.query.toLowerCase()) ||
      "bot".includes(activeAtToken.query.toLowerCase()))
      ? {
          start: activeAtToken.start,
          end: effectiveCaretIndex,
          botName: primaryBotName,
        }
      : null;

  const insertBotMention = () => {
    if (mentionCandidate === null) return;
    const insertion = `@${mentionCandidate.botName} `;
    const nextDraft =
      draft.slice(0, mentionCandidate.start) + insertion + draft.slice(mentionCandidate.end);
    const nextCaret = mentionCandidate.start + insertion.length;
    setBotQuickInvokeDraft(draftKey, nextDraft);
    setCaretIndex(nextCaret);
    setMentionDismissedAt(null);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el !== null) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const canOperateAllTargets =
    replyRoute.kind === "threads"
      ? replyRoute.targets.every(
          (target) => (ambientPermsByEnv.get(target.environmentId) ?? NO_AMBIENT_PERMS).canOperate,
        )
      : replyRoute.kind === "bot_by_environment"
        ? replyRoute.groups.every(
            (group) => (ambientPermsByEnv.get(group.environmentId) ?? NO_AMBIENT_PERMS).canOperate,
          )
        : replyRoute.kind === "default_bot"
          ? (ambientPermsByEnv.get(replyRoute.target.environmentId) ?? NO_AMBIENT_PERMS).canOperate
          : false;

  const showEscHint = mode === "sheet" && !escDismissed;
  const inputPlaceholder =
    effectiveSelectedTargets.length > 1
      ? showEscHint
        ? gt`Reply to ${{ count: effectiveSelectedTargets.length }} selected threads, or @${{ name: primaryBotName }} to route to Bot… (Esc to close)`
        : gt`Reply to ${{ count: effectiveSelectedTargets.length }} selected threads, or @${{ name: primaryBotName }} to route to Bot…`
      : effectiveSelectedTargets.length === 1
        ? showEscHint
          ? gt`Reply directly to this thread, or @${{ name: primaryBotName }} to route to Bot… (Esc to close)`
          : gt`Reply directly to this thread, or @${{ name: primaryBotName }} to route to Bot…`
        : showEscHint
          ? gt`Hand off a task or question to ${{ name: primaryBotName }}… (Esc to close)`
          : gt`Hand off a task or question to ${{ name: primaryBotName }}…`;

  const canSubmitReply =
    !submittingReply &&
    replyRoute.kind !== "none" &&
    canOperateAllTargets &&
    handoffImages.preparingCount === 0 &&
    (draft.trim().length > 0 || handoffImages.images.length > 0);

  const sendToBotEnvironment = async (input: {
    readonly environmentId: EnvironmentId;
    readonly prompt: string;
    readonly attachments: ReadonlyArray<UploadChatAttachment>;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> => {
    const envTarget = targetByEnvId.get(input.environmentId);
    let botThreadId = envTarget?.overview?.botThreadId ?? envTarget?.settings.botThreadId ?? null;
    if (botThreadId === null) {
      const perms = ambientPermsByEnv.get(input.environmentId) ?? NO_AMBIENT_PERMS;
      if (!perms.canEnsureBot) {
        return {
          ok: false,
          message: gt`Cannot start Bot thread on this environment.`,
        };
      }
      const ensured = await ensureBot({ environmentId: input.environmentId, input: {} });
      if (ensured._tag !== "Success") {
        return {
          ok: false,
          message:
            thrownErrorMessage(squashAtomCommandFailure(ensured), m) ??
            gt`Could not open ${{ name: envTarget?.botName ?? m(DEFAULT_BOT_NAME_MSG) }}.`,
        };
      }
      botThreadId = ensured.value.threadId;
    }
    const botShell = visibleThreads.find(
      (thread) => thread.environmentId === input.environmentId && thread.id === botThreadId,
    );
    const result = await startThreadTurn({
      environmentId: input.environmentId,
      input: {
        threadId: botThreadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: input.prompt,
          attachments: input.attachments,
        },
        ...(botShell !== undefined ? { modelSelection: botShell.modelSelection } : {}),
        runtimeMode: botShell?.runtimeMode ?? "auto",
        interactionMode: botShell?.interactionMode ?? "default",
        dispatchMode: "queue",
      },
    });
    if (result._tag !== "Success") {
      return {
        ok: false,
        message:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not send message to Bot.`,
      };
    }
    return { ok: true };
  };

  const submitReply = async () => {
    if (!canSubmitReply) return;
    const submittedDraftKey = draftKey;
    const trimmed = draft.trim();
    setSubmittingReply(true);
    const run = async () => {
      const attachments = await imagesToUploadAttachments(handoffImages.images);

      if (replyRoute.kind === "threads") {
        const results = await Promise.all(
          replyRoute.targets.map(async (target) => {
            const shell = visibleThreads.find(
              (thread) =>
                thread.environmentId === target.environmentId && thread.id === target.threadId,
            );
            const result = await startThreadTurn({
              environmentId: target.environmentId,
              input: {
                threadId: target.threadId,
                message: {
                  messageId: newMessageId(),
                  role: "user",
                  text: trimmed,
                  attachments,
                },
                ...(shell !== undefined ? { modelSelection: shell.modelSelection } : {}),
                runtimeMode: shell?.runtimeMode ?? "auto",
                interactionMode: shell?.interactionMode ?? "default",
                dispatchMode: "queue",
              },
            });
            return { target, result };
          }),
        );
        const failed = results.filter((entry) => entry.result._tag !== "Success");
        const touchedEnvs = new Set(results.map((entry) => entry.target.environmentId));
        for (const envId of touchedEnvs) botData.refreshEnvironment(envId);

        if (failed.length === 0) {
          handoffImages.takeImages();
          clearBotQuickInvokeDraft(submittedDraftKey);
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title:
                replyRoute.targets.length === 1
                  ? gt`Reply sent to ${{ title: replyRoute.targets[0]!.title }}`
                  : gt`Reply sent to ${{ count: replyRoute.targets.length }} threads`,
            }),
          );
          return;
        }
        const firstError = failed[0]!;
        const detail =
          firstError.result._tag === "Failure" && !isAtomCommandInterrupted(firstError.result)
            ? (thrownErrorMessage(squashAtomCommandFailure(firstError.result), m) ?? undefined)
            : undefined;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not send reply to ${{ count: failed.length }} thread(s)`,
            ...(detail !== undefined ? { description: detail } : {}),
          }),
        );
        return;
      }

      if (replyRoute.kind === "bot_by_environment") {
        const results = await Promise.all(
          replyRoute.groups.map(async (group) => {
            const prompt = buildAmbientBotRoutedPrompt({
              targets: group.targets,
              text: trimmed,
            });
            const outcome = await sendToBotEnvironment({
              environmentId: group.environmentId,
              prompt,
              attachments,
            });
            return { group, outcome };
          }),
        );
        for (const entry of results) botData.refreshEnvironment(entry.group.environmentId);
        const failed = results.filter((entry) => !entry.outcome.ok);
        if (failed.length === 0) {
          handoffImages.takeImages();
          clearBotQuickInvokeDraft(submittedDraftKey);
          const labels = replyRoute.groups
            .map((group) => `${group.environmentLabel} · ${group.botName}`)
            .join(", ");
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title:
                replyRoute.groups.length === 1
                  ? gt`Routed to ${{ bot: replyRoute.groups[0]!.botName }} on ${{ machine: replyRoute.groups[0]!.environmentLabel }}`
                  : gt`Routed to ${{ count: replyRoute.groups.length }} Bots`,
              ...(replyRoute.groups.length > 1 ? { description: labels } : {}),
            }),
          );
          return;
        }
        const firstFailed = failed[0]!;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not route to ${{ bot: firstFailed.group.botName }}`,
            description: firstFailed.outcome.ok ? undefined : firstFailed.outcome.message,
          }),
        );
        return;
      }

      if (replyRoute.kind === "default_bot") {
        const contextParts: string[] = [];
        if (liveContext !== null && !contextDetached) {
          if (liveContext.projectTitle) contextParts.push(`Project: ${liveContext.projectTitle}`);
          if (liveContext.branch) contextParts.push(`Branch: ${liveContext.branch}`);
          if (liveContext.threadTitle) contextParts.push(`Thread: ${liveContext.threadTitle}`);
          if (liveContext.threadId) contextParts.push(`Thread id: ${liveContext.threadId}`);
        }
        const prompt =
          contextParts.length > 0
            ? trimmed.length > 0
              ? `[Context: ${contextParts.join(" · ")}]\n${trimmed}`
              : `[Context: ${contextParts.join(" · ")}]`
            : trimmed;
        const outcome = await sendToBotEnvironment({
          environmentId: replyRoute.target.environmentId,
          prompt,
          attachments,
        });
        botData.refreshEnvironment(replyRoute.target.environmentId);
        if (outcome.ok) {
          handoffImages.takeImages();
          clearBotQuickInvokeDraft(submittedDraftKey);
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: gt`Sent to ${{ name: replyRoute.target.botName }}`,
            }),
          );
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not send to ${{ name: replyRoute.target.botName }}`,
            description: outcome.message,
          }),
        );
      }
    };
    await run()
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not send reply`,
            description: thrownErrorMessage(error, m) ?? undefined,
          }),
        );
      })
      .finally(() => {
        setSubmittingReply(false);
      });
  };

  const threadEnvironmentGroups =
    replyRoute.kind === "threads" ? groupAmbientTargetsByEnvironment(replyRoute.targets) : [];

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mentionCandidate !== null) {
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        insertBotMention();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMentionDismissedAt(mentionCandidate.start);
        return;
      }
    }
    if (
      ambient.activeTab === "decisions" &&
      viewMode === "single" &&
      pendingCount > 1 &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      ((draft.length === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey) ||
        event.altKey)
    ) {
      event.preventDefault();
      stepSingleItem(event.key === "ArrowRight" ? 1 : -1, true);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (canSubmitReply) {
        event.preventDefault();
        void submitReply();
      }
    }
  };

  // Todo tab actions
  const todoCreateTargetEnv = dispatchTarget?.environmentId ?? null;
  const todoCreateProjects =
    todoCreateTargetEnv !== null
      ? projects.filter(
          (project) => project.environmentId === todoCreateTargetEnv && !project.isScratch,
        )
      : [];
  const defaultTodoProject =
    (liveContext !== null &&
    liveContext.environmentId === todoCreateTargetEnv &&
    liveContext.projectId !== null
      ? todoCreateProjects.find((project) => project.id === liveContext.projectId)
      : undefined) ??
    todoCreateProjects[0] ??
    null;
  const canCreateTodoHere =
    todoCreateTargetEnv !== null &&
    defaultTodoProject !== null &&
    serverConfigs.get(todoCreateTargetEnv)?.workItems === true &&
    (ambientPermsByEnv.get(todoCreateTargetEnv) ?? NO_AMBIENT_PERMS).canCreateTodo;

  const refreshWorkItemsForEnv = (environmentId: EnvironmentId) => {
    appAtomRegistry.refresh(
      serverEnvironment.workItemsLive({ environmentId, input: { limit: 50 } }),
    );
  };

  const handleCreateTodo = async () => {
    const trimmed = newTodoText.trim();
    if (!canCreateTodoHere || todoCreateTargetEnv === null || defaultTodoProject === null) return;
    if (trimmed.length === 0 || busyTodoKey !== null) return;
    setBusyTodoKey("new-todo");
    const result = await mutateWorkItem({
      environmentId: todoCreateTargetEnv,
      input: {
        type: "create",
        commandId: CommandId.make(randomUUID()),
        projectId: defaultTodoProject.id,
        title: trimmed.length > 300 ? `${trimmed.slice(0, 299)}…` : trimmed,
        description: "",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });
    setBusyTodoKey(null);
    if (result._tag === "Success") {
      setNewTodoText("");
      refreshWorkItemsForEnv(todoCreateTargetEnv);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
        }),
      );
    }
  };

  const handleCompleteTodo = async (entry: AmbientTodoEntry) => {
    if (busyTodoKey !== null) return;
    setBusyTodoKey(entry.key);
    const result = await mutateWorkItem({
      environmentId: entry.environmentId,
      input: {
        type: "complete_todo",
        commandId: CommandId.make(randomUUID()),
        id: entry.item.id,
        expectedVersion: entry.item.version,
      },
    });
    setBusyTodoKey(null);
    if (result._tag === "Success") {
      refreshWorkItemsForEnv(entry.environmentId);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not complete the todo`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
        }),
      );
    }
  };

  const handleHandOffTodo = (entry: AmbientTodoEntry) => {
    const prompt = buildBotWorkItemPrompt(
      {
        title: entry.item.title,
        workItemId: entry.item.id,
        ...(entry.projectTitle ? { projectTitle: entry.projectTitle } : {}),
        intent: "implement",
      },
      m,
    );
    queueBotHandoff(entry.environmentId, prompt);
    prepareForNavigation();
    void navigate({
      to: "/bot",
      search: { env: entry.environmentId, view: "router" },
    });
  };

  const openBrief = () => {
    prepareForNavigation();
    const envId = dispatchTarget?.environmentId ?? allBotTargets[0]?.environmentId;
    void navigate({
      to: "/bot",
      search: envId !== undefined ? { env: envId } : {},
    });
  };

  const canPopOutCompanion = mode === "sheet" && threadPopoutsSupported;

  const tabs: ReadonlyArray<{
    readonly id: BotAmbientTab;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "decisions", label: gt`Needs call`, count: pendingCount },
    { id: "active", label: gt`In progress`, count: activeThreadRows.length },
    { id: "todos", label: gt`To-do list`, count: todos.length },
  ];

  const sendButtonLabel =
    replyRoute.kind === "bot_by_environment"
      ? replyRoute.groups.length > 1
        ? gt`Route to ${{ count: replyRoute.groups.length }} Bots`
        : gt`Route to Bot`
      : replyRoute.kind === "threads"
        ? replyRoute.targets.length > 1
          ? gt`Send (${{ count: replyRoute.targets.length }})`
          : gt`Reply`
        : gt`Send`;

  return (
    <div
      data-bot-companion-panel={isCompanion ? "" : undefined}
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", isCompanion && "h-full")}
    >
      {/* Zone 1: Compact Header (Pet + Bot name + Environment Switcher + Online/Offline + Brief) */}
      <div
        data-bot-companion-titlebar={isCompanion ? "" : undefined}
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/65 px-4 py-3",
          isCompanion &&
            "min-h-(--workspace-topbar-height) px-3 [[data-popout-window-buttons]_&]:pl-(--desktop-window-controls-inset) wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:drag]",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-2",
            isCompanion && "[-webkit-app-region:no-drag]",
          )}
        >
          <BotPetIcon
            petStyle={dispatchTarget?.effectivePetStyle}
            environmentId={dispatchTarget?.environmentId}
            visualState={filteredTargets.length === 0 ? "offline" : botData.visualState}
            iconClassName="size-4"
          />
          <span className="truncate text-sm font-semibold text-foreground">{primaryBotName}</span>
          <AmbientEnvironmentSwitcher
            environments={allEnvironments}
            connectedEnvironmentIds={connectedEnvironmentIdSet}
            excludedEnvironmentIds={globalEnvironmentFilter.excludedEnvironmentIds}
            machineByEnvironmentId={machineKindByEnvId}
            pendingCountByEnvironmentId={pendingCountByEnvId}
            primaryEnvironmentId={primaryEnvironmentId}
            onChange={globalEnvironmentFilter.setExcludedEnvironmentIds}
          />
        </div>

        <div
          className={cn(
            "flex shrink-0 items-center gap-1",
            isCompanion && "[-webkit-app-region:no-drag]",
          )}
        >
          {canPopOutCompanion ? (
            <SharedTooltipTrigger
              label={gt`Pop out companion window`}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Pop out companion window`}
                  onClick={launchBotCompanionPopout}
                />
              }
            >
              <PictureInPicture2Icon aria-hidden strokeWidth={1.5} className="size-3.5" />
            </SharedTooltipTrigger>
          ) : null}
          {allBotTargets.length > 0 ? (
            <Button size="xs" variant="ghost" aria-label={gt`Open brief`} onClick={openBrief}>
              {gt`Brief`}
              <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
            </Button>
          ) : null}
          {isCompanion ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={onClose}
              aria-label={gt`Close companion window`}
            >
              <XIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      {filteredTargets.length === 0 ? (
        <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
          <BotPetIcon visualState="offline" iconClassName="size-8" />
          <div className="flex max-w-sm flex-col gap-1">
            <p className="text-sm font-semibold text-foreground">
              {botData.hiddenByEnvironmentFilter
                ? gt`No Bot-enabled environments selected`
                : gt`Bot is turned off`}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {botData.hiddenByEnvironmentFilter
                ? gt`Clear the environment filter to view Bot across all connected environments.`
                : gt`Enable Bot in Labs settings on a connected machine to review approvals and coordinate threads here.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {botData.hiddenByEnvironmentFilter && botData.clearEnvironmentFilter ? (
              <Button size="sm" variant="default" onClick={botData.clearEnvironmentFilter}>
                {gt`Show all environments`}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="default"
                onClick={() => {
                  prepareForNavigation();
                  void navigate({ to: "/settings/labs", hash: "bot-beta" });
                }}
              >
                {gt`Open Labs settings`}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onClose}>
              {gt`Close`}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* Zone 2: Tabs + Single/List View Mode & Pager */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/55 px-4 py-2">
            <div
              role="tablist"
              aria-label={gt`Bot panel sections`}
              className="flex items-center gap-1"
            >
              {tabs.map((tab) => {
                const active = ambient.activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setBotAmbientTab(tab.id)}
                    className={cn(
                      "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      active
                        ? "bg-foreground/8 text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={cn(
                        "text-2xs tabular-nums",
                        active ? "text-foreground/80" : "text-muted-foreground/75",
                      )}
                    >
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            {ambient.activeTab === "decisions" ? (
              <div className="flex shrink-0 items-center gap-2">
                {viewMode === "single" && pendingCount > 0 ? (
                  <div
                    data-bot-ambient-pager=""
                    className="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/30 px-0.5 text-2xs text-foreground tabular-nums"
                  >
                    <SharedTooltipTrigger
                      label={gt`Previous decision (←)`}
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={currentSingleIndex <= 0}
                          aria-label={gt`Previous decision`}
                          onClick={() => stepSingleItem(-1)}
                        />
                      }
                    >
                      <ChevronLeftIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                    </SharedTooltipTrigger>
                    <span className="min-w-9 text-center font-medium">
                      {currentSingleIndex + 1} / {pendingCount}
                    </span>
                    <SharedTooltipTrigger
                      label={gt`Next decision (→)`}
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={currentSingleIndex >= pendingCount - 1}
                          aria-label={gt`Next decision`}
                          onClick={() => stepSingleItem(1)}
                        />
                      }
                    >
                      <ChevronRightIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                    </SharedTooltipTrigger>
                    {!arrowNavUsed && pendingCount > 1 ? (
                      <span
                        aria-hidden
                        className="hidden pr-1.5 text-2xs text-muted-foreground sm:inline"
                      >
                        ← →
                      </span>
                    ) : null}
                  </div>
                ) : null}

                <ToggleGroup
                  aria-label={gt`Decision display mode`}
                  data-bot-ambient-view-toggle=""
                  variant="segmented"
                  value={[viewMode]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value === "single" || value === "list") setViewMode(value);
                  }}
                >
                  <Toggle value="single">
                    <SquareIcon aria-hidden strokeWidth={1.5} className="size-3" />
                    <span>{gt`Single`}</span>
                  </Toggle>
                  <Toggle value="list">
                    <ListIcon aria-hidden strokeWidth={1.5} className="size-3" />
                    <span>{gt`List`}</span>
                  </Toggle>
                </ToggleGroup>
              </div>
            ) : null}
          </div>

          {/* Zone 3: Bounded Scrollable Content */}
          <ScrollArea focusRing={false} className="min-h-0 flex-1">
            {ambient.activeTab === "decisions" ? (
              <div className="flex flex-col">
                {decisionEntries.length === 0 &&
                filteredTargets.some((target) => target.loading) ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                    <Spinner size="xs" />
                    <span>{gt`Loading decisions…`}</span>
                  </div>
                ) : decisionEntries.length === 0 ? (
                  <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
                    <BotPetIcon
                      petStyle={dispatchTarget?.effectivePetStyle}
                      environmentId={dispatchTarget?.environmentId}
                      visualState={celebrating ? "celebrate" : botData.visualState}
                      animated
                      interactive
                      iconClassName="size-9"
                      spriteIconClassName="size-14"
                    />
                    <div className="flex max-w-xs flex-col gap-1">
                      <p className="text-sm font-medium text-foreground">
                        {gt`No decisions waiting`}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {gt`Approvals, questions, and delivery checks from every connected machine appear here.`}
                      </p>
                    </div>
                  </div>
                ) : viewMode === "single" ? (
                  <div className="flex flex-col">
                    {visiblePendingEntries.length > 1 ? (
                      <div
                        data-bot-ambient-quick-strip=""
                        role="navigation"
                        aria-label={gt`Quick switch decisions`}
                        className="flex items-center gap-1.5 overflow-x-auto px-4 pt-3 pb-0.5"
                      >
                        {visiblePendingEntries.map((entry, idx) => {
                          const isCurrent = idx === currentSingleIndex;
                          const itemThreadKey = decisionThreadKeyByEntryKey.get(entry.key) ?? null;
                          const isPinned =
                            itemThreadKey !== null &&
                            effectiveSelectedKeys.length > 1 &&
                            effectiveSelectedKeySet.has(itemThreadKey);
                          return (
                            <button
                              key={entry.key}
                              type="button"
                              aria-current={isCurrent ? "true" : undefined}
                              onMouseDown={(event) => {
                                if (event.shiftKey) event.preventDefault();
                              }}
                              onClick={(event) => jumpToSingleItem(idx, event)}
                              className={cn(
                                "inline-flex h-6 max-w-48 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-2xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                isCurrent
                                  ? "border-foreground/20 bg-foreground/10 font-medium text-foreground"
                                  : isPinned
                                    ? "border-foreground/30 bg-muted/60 text-foreground"
                                    : "border-transparent bg-muted/45 text-muted-foreground hover:bg-muted/75 hover:text-foreground",
                              )}
                            >
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  decisionDotClass(entry.scopedItem.item),
                                )}
                              />
                              {showEnvironmentMeta ? (
                                <span
                                  data-privacy="project"
                                  className="shrink-0 text-muted-foreground"
                                >
                                  {entry.scopedItem.environmentLabel}
                                </span>
                              ) : null}
                              <span data-privacy="title" className="min-w-0 truncate">
                                {entry.scopedItem.item.targetTitle}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}

                    {activeSingleEntry !== null ? (
                      (() => {
                        const meta = resolveBotInboxItemMetadata({
                          environmentId: activeSingleEntry.scopedItem.environmentId,
                          targetThreadId: activeSingleEntry.scopedItem.item.targetThreadId,
                          deliveryProjectId: activeSingleEntry.scopedItem.item.delivery?.projectId,
                          item: activeSingleEntry.scopedItem.item,
                          visibleThreads,
                          projects,
                        });
                        const threadKey =
                          decisionThreadKeyByEntryKey.get(activeSingleEntry.key) ?? null;
                        const pinnedInMulti =
                          threadKey !== null &&
                          effectiveSelectedKeys.length > 1 &&
                          effectiveSelectedKeySet.has(threadKey);
                        return (
                          <BotDecisionItem
                            key={activeSingleEntry.key}
                            scopedItem={activeSingleEntry.scopedItem}
                            index={currentSingleIndex}
                            actions={actions}
                            existingLaneKeys={existingLaneKeys}
                            projectTitle={meta.projectTitle}
                            pullRequestRef={meta.pullRequestRef}
                            pullRequestUrl={meta.pullRequestUrl}
                            showEnvironment={showEnvironmentMeta}
                            environmentMachineKind={machineKindByEnvId.get(
                              activeSingleEntry.scopedItem.environmentId,
                            )}
                            density="compact"
                            inlineReplyAvailable={threadKey !== null}
                            selectable={false}
                            selected={false}
                            headerAction={
                              visiblePendingEntries.length > 1 && threadKey !== null ? (
                                <button
                                  type="button"
                                  data-bot-ambient-pin-multi=""
                                  onClick={() => togglePinCurrentInMultiSelect(threadKey)}
                                  className={cn(
                                    "inline-flex h-5 cursor-pointer items-center gap-1 rounded-md border px-2 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                    pinnedInMulti
                                      ? "border-foreground/25 bg-foreground/10 text-foreground"
                                      : "border-border/80 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                                  )}
                                >
                                  {pinnedInMulti ? (
                                    <>
                                      <CheckIcon
                                        aria-hidden
                                        strokeWidth={1.75}
                                        className="size-3"
                                      />
                                      <span>{gt`In multi-reply`}</span>
                                    </>
                                  ) : (
                                    <>
                                      <PlusIcon aria-hidden strokeWidth={1.75} className="size-3" />
                                      <span>{gt`Multi-reply`}</span>
                                    </>
                                  )}
                                </button>
                              ) : undefined
                            }
                            onSelect={
                              threadKey !== null
                                ? (event) =>
                                    handleSelectSession(
                                      decisionOrderedThreadKeys,
                                      threadKey,
                                      event,
                                      activeSingleEntry.key,
                                    )
                                : undefined
                            }
                            inlineReceipt={activeSingleEntry.receipt}
                            onBeforeNavigate={prepareForNavigation}
                          />
                        );
                      })()
                    ) : (
                      <div className="flex flex-col divide-y divide-border/55">
                        {indexedDecisionEntries.map(({ entry }) =>
                          entry.kind === "settled" ? (
                            <BotSettledReceiptRow
                              key={entry.key}
                              receipt={entry.receipt}
                              showEnvironment={showEnvironmentMeta}
                              environmentMachineKind={machineKindByEnvId.get(
                                entry.receipt.environmentId,
                              )}
                              density="compact"
                              onOpenThread={
                                entry.receipt.targetThreadId !== null
                                  ? () =>
                                      actions.openThread(
                                        entry.receipt.environmentId,
                                        entry.receipt.targetThreadId!,
                                      )
                                  : undefined
                              }
                            />
                          ) : null,
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col divide-y divide-border/55">
                    {indexedDecisionEntries.map(({ entry, displayIndex }) => {
                      if (entry.kind === "settled") {
                        return (
                          <BotSettledReceiptRow
                            key={entry.key}
                            receipt={entry.receipt}
                            showEnvironment={showEnvironmentMeta}
                            environmentMachineKind={machineKindByEnvId.get(
                              entry.receipt.environmentId,
                            )}
                            density="compact"
                            onOpenThread={
                              entry.receipt.targetThreadId !== null
                                ? () =>
                                    actions.openThread(
                                      entry.receipt.environmentId,
                                      entry.receipt.targetThreadId!,
                                    )
                                : undefined
                            }
                          />
                        );
                      }
                      const meta = resolveBotInboxItemMetadata({
                        environmentId: entry.scopedItem.environmentId,
                        targetThreadId: entry.scopedItem.item.targetThreadId,
                        deliveryProjectId: entry.scopedItem.item.delivery?.projectId,
                        item: entry.scopedItem.item,
                        visibleThreads,
                        projects,
                      });
                      const threadKey = decisionThreadKeyByEntryKey.get(entry.key) ?? null;
                      return (
                        <BotDecisionItem
                          key={entry.key}
                          scopedItem={entry.scopedItem}
                          index={displayIndex}
                          actions={actions}
                          existingLaneKeys={existingLaneKeys}
                          projectTitle={meta.projectTitle}
                          pullRequestRef={meta.pullRequestRef}
                          pullRequestUrl={meta.pullRequestUrl}
                          showEnvironment={showEnvironmentMeta}
                          environmentMachineKind={machineKindByEnvId.get(
                            entry.scopedItem.environmentId,
                          )}
                          density="compact"
                          inlineReplyAvailable={threadKey !== null}
                          selectable={threadKey !== null}
                          selected={threadKey !== null && effectiveSelectedKeySet.has(threadKey)}
                          onSelect={
                            threadKey !== null
                              ? (event) =>
                                  handleSelectSession(
                                    decisionOrderedThreadKeys,
                                    threadKey,
                                    event,
                                    entry.key,
                                  )
                              : undefined
                          }
                          inlineReceipt={entry.receipt}
                          onBeforeNavigate={prepareForNavigation}
                        />
                      );
                    })}
                  </div>
                )}

                {filteredUpdates.length > 0 ? (
                  <div className="border-t border-border/50 px-2 py-2">
                    <button
                      type="button"
                      aria-expanded={updatesOpen}
                      onClick={() => setUpdatesOpen((value) => !value)}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    >
                      <ChevronDownIcon
                        aria-hidden
                        strokeWidth={1.5}
                        className={cn(
                          "size-3.5 transition-transform",
                          !updatesOpen && "-rotate-90",
                        )}
                      />
                      <span>{gt`Recent updates (${{ count: filteredUpdates.length }})`}</span>
                    </button>
                    {updatesOpen ? (
                      <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                        {filteredUpdates.map((scopedGroup) => {
                          const busy = actions.busyGroupKeys.has(scopedGroup.key);
                          const canDismiss = actions.permissionsFor(
                            scopedGroup.environmentId,
                          ).canDismiss;
                          const first = scopedGroup.group.items[0];
                          const summary =
                            first === undefined ? "" : formatBotInboxSummary(first, m);
                          return (
                            <li
                              key={scopedGroup.key}
                              className="flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50"
                            >
                              <button
                                type="button"
                                disabled={scopedGroup.group.targetThreadId === null}
                                onClick={() => {
                                  if (scopedGroup.group.targetThreadId !== null) {
                                    actions.openThread(
                                      scopedGroup.environmentId,
                                      scopedGroup.group.targetThreadId,
                                    );
                                  }
                                }}
                                className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left disabled:cursor-default"
                              >
                                <span className="flex items-center gap-1.5">
                                  <span
                                    data-privacy="title"
                                    className="truncate text-xs font-medium text-foreground"
                                  >
                                    {scopedGroup.group.targetTitle}
                                  </span>
                                  {showEnvironmentMeta ? (
                                    <BotEnvironmentTag
                                      label={scopedGroup.environmentLabel}
                                      machineKind={machineKindByEnvId.get(
                                        scopedGroup.environmentId,
                                      )}
                                      size="xs"
                                    />
                                  ) : null}
                                </span>
                                {summary.trim() !== "" ? (
                                  <span
                                    data-privacy="message"
                                    className="truncate text-2xs text-muted-foreground"
                                  >
                                    {summary}
                                  </span>
                                ) : null}
                              </button>
                              {canDismiss ? (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={busy}
                                  aria-label={gt`Dismiss update`}
                                  onClick={() => void actions.dismissGroup(scopedGroup)}
                                >
                                  {busy ? (
                                    <Spinner size="xs" />
                                  ) : (
                                    <XIcon aria-hidden strokeWidth={1.5} className="size-3" />
                                  )}
                                </Button>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : ambient.activeTab === "active" ? (
              <div className="flex flex-col divide-y divide-border/50">
                {activeThreadRows.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                    <p className="text-sm font-medium text-foreground">
                      {gt`No supervised threads running`}
                    </p>
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {gt`Threads supervised by ${{ name: primaryBotName }} across your connected machines will appear here.`}
                    </p>
                  </div>
                ) : (
                  activeThreadRows.map((row) => {
                    const threadKey = ambientThreadKey(row.environmentId, row.threadId);
                    const selected = effectiveSelectedKeySet.has(threadKey);
                    const statusLabel = formatBotSupervisedThreadStatusLabel(row.status, gt);
                    const timeLabel = formatRelativeTimeLabel(row.updatedAt, undefined, m);
                    const openRowThread = () => {
                      prepareForNavigation();
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(row.environmentId, row.threadId),
                        ),
                      });
                    };
                    return (
                      <div
                        key={row.key}
                        data-bot-active-thread-key={threadKey}
                        data-selected={selected ? "true" : undefined}
                        onMouseDown={(event) => {
                          if (event.shiftKey) event.preventDefault();
                        }}
                        onClick={(event) => {
                          const target = event.target;
                          if (target instanceof Element && target.closest("button, a") !== null) {
                            return;
                          }
                          handleSelectSession(activeOrderedThreadKeys, threadKey, event);
                        }}
                        onDoubleClick={openRowThread}
                        className={cn(
                          "flex cursor-pointer items-center gap-2 border-l-2 px-4 py-3 transition-colors hover:bg-muted/35",
                          selected ? "border-l-foreground bg-muted/40" : "border-l-transparent",
                        )}
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex items-center gap-2">
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                BOT_ACTIVE_ROW_DOT_CLASS[row.status],
                              )}
                            />
                            <span
                              data-privacy="title"
                              className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                            >
                              {row.title}
                            </span>
                            <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                              {statusLabel}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-2xs text-muted-foreground">
                            {showEnvironmentMeta ? (
                              <BotEnvironmentTag
                                label={row.environmentLabel}
                                machineKind={row.environmentMachineKind}
                                size="xs"
                              />
                            ) : null}
                            {row.projectTitle !== null ? (
                              <span data-privacy="project" className="truncate">
                                {row.projectTitle}
                              </span>
                            ) : null}
                            {row.branch !== null ? (
                              <>
                                <span aria-hidden>·</span>
                                <span className="inline-flex items-center gap-0.5 font-mono">
                                  <GitBranchIcon
                                    aria-hidden
                                    strokeWidth={1.5}
                                    className="size-3 shrink-0"
                                  />
                                  <span
                                    data-privacy={
                                      isSensitiveBranchName(row.branch) ? "title" : undefined
                                    }
                                    className="max-w-36 truncate"
                                  >
                                    {row.branch}
                                  </span>
                                </span>
                              </>
                            ) : null}
                            {timeLabel !== "" ? (
                              <span className="ml-auto shrink-0 tabular-nums">{timeLabel}</span>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {row.laneExists && row.laneThreadId !== null ? (
                            <Button
                              size="xs"
                              variant="ghost-muted"
                              onClick={() => actions.openLane(row.environmentId, row.laneThreadId!)}
                            >
                              {gt`Log`}
                            </Button>
                          ) : null}
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt`Open thread`}
                            onClick={openRowThread}
                          >
                            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              /* Tab 3: To-do list */
              <div className="flex flex-col">
                {canCreateTodoHere ? (
                  <div className="flex items-center gap-2 border-b border-border/55 px-4 py-3">
                    <PlusIcon
                      aria-hidden
                      strokeWidth={1.5}
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <input
                      type="text"
                      value={newTodoText}
                      data-bot-ambient-todo-input=""
                      disabled={busyTodoKey === "new-todo"}
                      onChange={(event) => setNewTodoText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter" && newTodoText.trim().length > 0) {
                          event.preventDefault();
                          void handleCreateTodo();
                        }
                      }}
                      placeholder={gt`Add a personal todo…`}
                      aria-label={gt`Add a personal todo`}
                      className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder"
                    />
                    {newTodoText.trim().length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyTodoKey === "new-todo"}
                        onClick={() => void handleCreateTodo()}
                      >
                        {busyTodoKey === "new-todo" ? <Spinner size="xs" /> : gt`Add`}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {todos.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                    <p className="text-sm font-medium text-foreground">{gt`No queued todos`}</p>
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {gt`Personal todos across your selected environments appear here.`}
                    </p>
                  </div>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
                    {todos.map((entry) => {
                      const perms = ambientPermsByEnv.get(entry.environmentId) ?? NO_AMBIENT_PERMS;
                      const canComplete =
                        perms.canCompleteTodo &&
                        entry.item.executionCount === 0 &&
                        entry.item.status !== "in_review" &&
                        !entry.item.archived &&
                        entry.item.status !== "done" &&
                        !entry.item.issue &&
                        !entry.item.deliverySummary &&
                        !workItemBlockedByVerification(entry.item);
                      const busy = busyTodoKey === entry.key;
                      const timeLabel = formatRelativeTimeLabel(entry.item.updatedAt, undefined, m);
                      return (
                        <li
                          key={entry.key}
                          data-bot-ambient-todo-key={entry.key}
                          className="flex items-center gap-2.5 px-4 py-3 transition-colors hover:bg-muted/30"
                        >
                          {canComplete ? (
                            <button
                              type="button"
                              disabled={busyTodoKey !== null}
                              aria-label={gt`Complete todo`}
                              onClick={() => void handleCompleteTodo(entry)}
                              className="group/check inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-default disabled:opacity-50"
                            >
                              {busy ? (
                                <Spinner size="xs" />
                              ) : (
                                <>
                                  <CircleIcon
                                    aria-hidden
                                    strokeWidth={1.5}
                                    className="size-3.5 group-hover/check:hidden"
                                  />
                                  <CheckIcon
                                    aria-hidden
                                    strokeWidth={1.5}
                                    className="hidden size-3.5 group-hover/check:block"
                                  />
                                </>
                              )}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => {
                              prepareForNavigation();
                              void navigate({
                                to: "/bot",
                                search: {
                                  env: entry.environmentId,
                                  view: "ledger",
                                  workItemId: entry.item.id,
                                },
                              });
                            }}
                            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:rounded focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <span
                              data-privacy="title"
                              className="truncate text-sm font-medium text-foreground"
                            >
                              {entry.item.title}
                            </span>
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
                              {showEnvironmentMeta ? (
                                <BotEnvironmentTag
                                  label={entry.environmentLabel}
                                  machineKind={entry.machineKind}
                                  size="xs"
                                />
                              ) : null}
                              {entry.projectTitle !== null ? (
                                <span data-privacy="project" className="truncate">
                                  {entry.projectTitle}
                                </span>
                              ) : null}
                              {timeLabel !== "" ? (
                                <span className="tabular-nums">{timeLabel}</span>
                              ) : null}
                            </span>
                          </button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={workItemBlockedByVerification(entry.item)}
                            onClick={() => handleHandOffTodo(entry)}
                          >
                            {gt`Hand off`}
                            <ArrowUpRightIcon aria-hidden strokeWidth={1.5} />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </ScrollArea>

          {/* Zone 4: Docked Unified Reply Composer */}
          <div
            data-bot-ambient-composer=""
            onPaste={handoffImages.handlePaste}
            {...handoffImages.dragHandlers}
            className={cn(
              "relative flex shrink-0 flex-col border-t border-border/65 bg-popover transition-colors",
              handoffImages.isDragOver && "bg-accent/35 ring-1 ring-inset ring-ring",
            )}
          >
            {/* Selected sessions strip + dedicated auto-route preview line */}
            {effectiveSelectedTargets.length > 0 ? (
              <div
                data-bot-ambient-selected-bar=""
                className="flex flex-col gap-1.5 px-4 pt-3 pb-1 text-2xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="shrink-0 font-medium text-muted-foreground">
                    {replyRoute.kind === "bot_by_environment" ? gt`Linked threads` : gt`Reply to`}
                  </span>
                  {effectiveSelectedTargets.map((target) => (
                    <span
                      key={target.key}
                      data-bot-ambient-selected-chip={target.key}
                      className="inline-flex h-5 max-w-52 items-center gap-1 rounded-md border border-border/75 bg-muted/50 px-1.5 text-2xs text-foreground"
                    >
                      {showEnvironmentMeta ? (
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={target.machineKind}
                          strokeWidth={1.5}
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                      ) : null}
                      {showEnvironmentMeta ? (
                        <span
                          data-privacy="project"
                          className="max-w-16 shrink-0 truncate text-muted-foreground"
                        >
                          {target.environmentLabel}
                        </span>
                      ) : null}
                      <span data-privacy="title" className="min-w-0 truncate font-medium">
                        {target.title}
                      </span>
                      <button
                        type="button"
                        aria-label={gt`Remove ${{ title: target.title }}`}
                        onClick={() => removeSelectedTarget(target.key)}
                        className="inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                      >
                        <XIcon aria-hidden strokeWidth={1.5} className="size-2.5" />
                      </button>
                    </span>
                  ))}
                  {effectiveSelectedTargets.length > 1 ? (
                    <button
                      type="button"
                      onClick={clearSelectedTargets}
                      className="cursor-pointer rounded px-1 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {gt`Clear`}
                    </button>
                  ) : null}
                </div>

                {replyRoute.kind === "bot_by_environment" ? (
                  <div
                    data-bot-ambient-auto-route="bot"
                    className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
                  >
                    <span className="shrink-0 font-medium">{gt`Auto-route`}</span>
                    {replyRoute.groups.map((group) => (
                      <span
                        key={group.environmentId}
                        className="inline-flex h-5 items-center gap-1 rounded-md border border-foreground/20 bg-foreground/8 px-1.5 text-2xs font-medium text-foreground"
                      >
                        {showEnvironmentMeta ? (
                          <EnvironmentMachineIcon
                            aria-hidden
                            kind={group.machineKind}
                            strokeWidth={1.5}
                            className="size-3 shrink-0 text-muted-foreground"
                          />
                        ) : null}
                        <span data-privacy="project">
                          {showEnvironmentMeta
                            ? `${group.environmentLabel} → ${group.botName}`
                            : group.botName}
                        </span>
                        {replyRoute.groups.length > 1 || group.targets.length > 1 ? (
                          <span className="font-normal text-muted-foreground tabular-nums">
                            {gt`${{ count: group.targets.length }} items`}
                          </span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : threadEnvironmentGroups.length > 1 ? (
                  <div
                    data-bot-ambient-auto-route="threads"
                    className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
                  >
                    <span className="shrink-0 font-medium">{gt`Auto-route`}</span>
                    {threadEnvironmentGroups.map((group) => (
                      <span
                        key={group.environmentId}
                        className="inline-flex h-5 items-center gap-1 rounded-md bg-foreground/7 px-1.5 text-2xs font-medium text-foreground"
                      >
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={group.machineKind}
                          strokeWidth={1.5}
                          className="size-3 shrink-0 text-muted-foreground"
                        />
                        <span data-privacy="project">{group.environmentLabel}</span>
                        <span className="font-normal text-muted-foreground tabular-nums">
                          {gt`${{ count: group.targets.length }} threads`}
                        </span>
                      </span>
                    ))}
                    <span className="text-muted-foreground/80">
                      {gt`Direct to each thread in its environment`}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : liveContext !== null ? (
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-1 text-2xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 font-medium text-muted-foreground/80">
                    {contextDetached ? gt`Context detached` : gt`Context`}
                  </span>
                  {!contextDetached ? (
                    <>
                      {liveContext.projectTitle !== null ? (
                        <span
                          data-privacy="project"
                          className="max-w-32 truncate font-medium text-foreground/85"
                        >
                          {liveContext.projectTitle}
                        </span>
                      ) : null}
                      {liveContext.threadTitle !== null ? (
                        <span data-privacy="title" className="max-w-44 truncate">
                          {liveContext.threadTitle}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        aria-label={gt`Detach thread context`}
                        onClick={() => setContextDetached(true)}
                        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                      >
                        <XIcon aria-hidden strokeWidth={1.5} className="size-3" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setContextDetached(false)}
                      className="cursor-pointer font-medium text-foreground/80 underline-offset-2 hover:underline"
                    >
                      {gt`Attach`}
                    </button>
                  )}
                </div>
                {dispatchTarget !== null ? (
                  <span className="shrink-0 text-muted-foreground">
                    {showEnvironmentMeta
                      ? `${dispatchTarget.label} · ${dispatchTarget.botName}`
                      : dispatchTarget.botName}
                  </span>
                ) : null}
              </div>
            ) : null}

            {/* Lightweight @bot mention suggestion popover */}
            {mentionCandidate !== null ? (
              <div
                role="listbox"
                aria-label={gt`Mention Bot`}
                className="absolute bottom-full left-4 z-20 mb-1.5 rounded-xl border border-border bg-popover p-1 shadow-md"
              >
                <button
                  type="button"
                  role="option"
                  aria-selected
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertBotMention();
                  }}
                  className="flex cursor-pointer items-center gap-2 rounded-lg bg-muted/70 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-muted"
                >
                  <BotPetIcon
                    petStyle={dispatchTarget?.effectivePetStyle}
                    environmentId={dispatchTarget?.environmentId}
                    iconClassName="size-3.5"
                  />
                  <span className="font-medium">@{mentionCandidate.botName}</span>
                  <span className="text-2xs text-muted-foreground">
                    {gt`Route by thread environment`}
                  </span>
                </button>
              </div>
            ) : null}

            <div className="flex items-end gap-3 px-4 py-3">
              <textarea
                ref={inputRef}
                rows={2}
                value={draft}
                data-bot-ambient-input
                disabled={submittingReply}
                onChange={(event) => {
                  setBotQuickInvokeDraft(draftKey, event.target.value);
                  setCaretIndex(event.target.selectionStart ?? event.target.value.length);
                  setMentionDismissedAt(null);
                }}
                onSelect={(event) => {
                  setCaretIndex(event.currentTarget.selectionStart ?? draft.length);
                }}
                onKeyDown={handleInputKeyDown}
                placeholder={inputPlaceholder}
                aria-label={gt`Reply or message ${{ name: primaryBotName }}`}
                className="min-h-12 max-h-28 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-0 text-sm leading-6 text-foreground outline-none placeholder:text-placeholder"
              />
              <div className="flex shrink-0 items-center pb-0.5">
                <Button
                  size="xs"
                  variant="default"
                  disabled={!canSubmitReply}
                  onClick={() => void submitReply()}
                  aria-label={sendButtonLabel}
                >
                  {submittingReply ? <Spinner size="xs" /> : null}
                  {sendButtonLabel}
                  <CornerDownLeftIcon aria-hidden strokeWidth={1.5} />
                </Button>
              </div>
            </div>

            <BotHandoffImageStrip
              images={handoffImages.images}
              preparingCount={handoffImages.preparingCount}
              onRemove={handoffImages.removeImage}
              className="px-4 pb-3"
            />
          </div>
        </>
      )}
    </div>
  );
}
