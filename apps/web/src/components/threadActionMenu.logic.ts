import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";
import { effectiveBotName, type ContextMenuItem, type ThreadGroup } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { middleTruncateText } from "./ui/middle-truncate";

export type ThreadActionMenuId =
  | "find"
  | "popout"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "bot:pause"
  | "bot:resume"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | GroupMenuId
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "share-guest"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

/** `group` opens the dialog. `group:<id>` joins that group. `groups` is the submenu itself. */
export type GroupMenuId = "groups" | "group" | `group:${string}` | "ungroup";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** Labs pop-out windows are on and this surface can open one. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly grouped?: boolean;
  /** The groups this thread can join. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
  readonly branch: string | null;
  readonly projectFilter: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Bot supervision state for eligible top-level non-archived threads. */
  readonly botSupervision?: {
    readonly isSupervised: boolean;
    readonly botName?: string;
    /** Updating supervision writes server settings; omit to fall back to `canOperate`. */
    readonly canManage?: boolean;
  } | null;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "popout",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "bot:pause",
    "bot:resume",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

/**
 * The server marks unread against the latest run's completion, and a stopped run never reads as
 * unread, so only a run that finished on its own can be marked unread.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
): boolean {
  return run?.completedAt != null && run.status !== "interrupted" && run.status !== "cancelled";
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

/** Lists the groups to join. With none to join, the entry opens the dialog for a new group. */
export function buildGroupMenuItems(
  state: {
    readonly grouped: boolean;
    readonly groups: ReadonlyArray<ThreadGroup>;
    readonly disabled?: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<GroupMenuId>> {
  const { grouped, groups } = state;
  const lock = state.disabled ? { disabled: true } : {};
  return [
    groups.length === 0
      ? {
          id: "group",
          label: grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
          ...lock,
        }
      : {
          id: "groups",
          label: grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          ...lock,
          children: [
            ...groups.map((group) => ({
              id: `group:${group.id}` as const,
              label: group.name,
              ...lock,
            })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true, ...lock },
          ],
        },
    ...(grouped
      ? [
          {
            id: "ungroup" as const,
            label: resolve(msg("Remove from group")),
            icon: "ungroup",
            ...lock,
          },
        ]
      : []),
  ];
}

const MAX_BRANCH_MENU_LABEL_LENGTH = 23;

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  t: UiTranslator = translateUi.bind(null, "en"),
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canFind
      ? [{ id: "find" as const, label: t("Find in thread"), icon: "text-search" }]
      : []),
    ...(state.canPopout
      ? [
          state.isPoppedOut
            ? {
                id: "popout" as const,
                label: t("Return to main window"),
                icon: "square-arrow-down-left",
              }
            : {
                id: "popout" as const,
                label: t("Pop out into window"),
                icon: "square-arrow-out-up-right",
              },
        ]
      : []),
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: t("New thread on {branch}", {
              branch: middleTruncateText(state.branch, MAX_BRANCH_MENU_LABEL_LENGTH),
            }),
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: t("Unpin thread"), icon: "pin-off" }
            : { id: "pin" as const, label: t("Pin thread"), icon: "pin" },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? { id: "unsettle" as const, label: t("Un-settle thread"), icon: "circle-check" }
            : { id: "settle" as const, label: t("Settle thread"), icon: "circle-check" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: t("Wake thread"), icon: "clock" }
            : {
                id: "snooze" as const,
                label: t("Snooze"),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: preset.label,
                    detail: preset.whenLabel,
                  })),
                  {
                    id: "snooze:custom" as const,
                    label: t("Custom…"),
                    separatorBefore: state.snoozePresets.length > 0,
                  },
                ],
              },
        ]
      : []),
    ...(state.grouped !== undefined
      ? buildGroupMenuItems({ grouped: state.grouped, groups: state.groups ?? [] })
      : []),
    {
      id: "rename",
      label: t("Rename thread"),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: t(state.isRegeneratingTitle ? "Regenerating…" : "Regenerate title"),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: t("Mark unread"), icon: "mail-open" }]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: t("Share with guest"), icon: "user-plus" }]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: t("Move to project…"),
            icon: "folder",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: t("Continue on another machine…"),
            icon: "monitor-up",
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: t("Turn into project"),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: t("Auto-settle behavior"),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: t("Follow settings"),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: t("Never"),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    ...(state.botSupervision
      ? (() => {
          const name = effectiveBotName(state.botSupervision.botName);
          const disabled =
            state.botSupervision.canManage === undefined
              ? !state.canOperate
              : !state.botSupervision.canManage;
          return [
            state.botSupervision.isSupervised
              ? {
                  id: "bot:pause" as const,
                  label: t("Pause {name} supervision", { name }),
                  icon: "eye-off",
                  disabled,
                }
              : {
                  id: "bot:resume" as const,
                  label: t("Resume {name} supervision", { name }),
                  icon: "compass",
                  disabled,
                },
          ];
        })()
      : []),
    {
      id: "copy",
      label: t("Copy"),
      icon: "copy",
      separatorBefore: true,
      children: [
        { id: "copy-path", label: t("Path"), icon: "folder" },
        ...(state.branch
          ? [{ id: "copy-branch" as const, label: t("Branch"), icon: "git-branch" }]
          : []),
        { id: "copy-thread", label: t("Thread"), icon: "message-square" },
        { id: "copy-thread-id", label: t("Thread ID"), icon: "hash" },
      ],
    },
    { id: "project-settings", label: t("Project settings"), icon: "settings" },
    {
      id: "archive",
      label: t("Archive thread"),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: t("Delete"),
      destructive: true,
      icon: "trash",
    },
  ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id) &&
        !(state.canTriage === true && isThreadTriageAction(item.id))
          ? {
              ...item,
              disabled: true,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}
