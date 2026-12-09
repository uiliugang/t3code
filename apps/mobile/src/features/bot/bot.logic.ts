import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  DEFAULT_BOT_ICON,
  isListedThreadLineage,
  type BotIconId,
  type EnvironmentId,
  type ServerSettings,
  type ThreadId,
  type WechatState,
} from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";

export type BotSymbolName =
  | "cat"
  | "dog"
  | "hare"
  | "bird"
  | "pawprint"
  | "tortoise"
  | "fish"
  | "robot";

export const BOT_SYMBOL_BY_ICON: Readonly<Record<BotIconId, BotSymbolName>> = {
  cat: "cat",
  paw: "pawprint",
  dog: "dog",
  rabbit: "hare",
  bird: "bird",
  squirrel: "pawprint",
  turtle: "tortoise",
  fish: "fish",
  bot: "robot",
};

export function botSymbolName(icon: BotIconId | null | undefined): BotSymbolName {
  if (!icon) return BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
  return BOT_SYMBOL_BY_ICON[icon] ?? BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
}

/** Native iOS UITabBarItem requires a built-in SF Symbol name (custom Tabler "robot" has no SF Symbol). */
export function botNativeIosSfSymbol(icon: BotIconId | null | undefined): string {
  const symbol = botSymbolName(icon);
  return symbol === "robot" ? "cpu" : symbol;
}

export type MobileWechatStatus =
  | "paused"
  | "not-bound"
  | "connected"
  | "awaiting-activation"
  | "offline";

/** What the Bot app bar shows for WeChat: nothing, a pairing entry, or the connection state. */
export type MobileWechatHeader =
  | { readonly kind: "hidden" }
  | { readonly kind: "connect" }
  | { readonly kind: "status"; readonly status: MobileWechatStatus };

export function mobileWechatHeader(input: {
  readonly wechatEnabled: boolean;
  readonly canMutateWechat: boolean;
  readonly boundToBot: boolean;
  readonly state:
    | Pick<WechatState, "botId" | "enabled" | "activated" | "status">
    | null
    | undefined;
}): MobileWechatHeader {
  if (!input.wechatEnabled || !input.canMutateWechat) return { kind: "hidden" };
  const state = input.state;
  if (!state?.botId) return { kind: "connect" };
  if (!state.enabled) return { kind: "status", status: "paused" };
  if (!input.boundToBot) return { kind: "status", status: "not-bound" };
  if (state.status === "connected" && state.activated) {
    return { kind: "status", status: "connected" };
  }
  if (!state.activated) return { kind: "status", status: "awaiting-activation" };
  return { kind: "status", status: "offline" };
}

export interface MobileBotStatus {
  readonly botThread: EnvironmentThreadShell | null;
  readonly botNeedsInput: boolean;
  readonly botWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export function isMobileBotThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  // Keep the bot's own thread hidden even after the switch is turned off; otherwise the internal
  // `bot:` thread leaks into the normal phone thread list.
  return settings?.botThreadId === thread.id || thread.id.startsWith("bot:");
}

/** The fields that decide whether a thread can be handed to the Bot at all. */
export type MobileBotSupervisionThread = Pick<
  EnvironmentThreadShell,
  "id" | "archivedAt" | "lineage" | "handoff" | "settledOverride" | "settledAt"
>;

/** A settled thread has ended its work; supervision would never observe anything again. */
function isMobileSettledThread(
  thread: Pick<EnvironmentThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

/**
 * Structural eligibility, independent of the environment's Bot switch, so lists and the header
 * agree with the web client about `bot:` leftovers, unlisted lineages, moved copies and ended
 * threads.
 */
export function isMobileBotSupervisionThreadEligible(thread: MobileBotSupervisionThread): boolean {
  if (thread.id.startsWith("bot:")) return false;
  return (
    thread.archivedAt === null &&
    isListedThreadLineage(thread.lineage) &&
    !threadHandoffClosesComposer(thread.handoff) &&
    !isMobileSettledThread(thread)
  );
}

export function isMobileBotSupervisionEligible(
  thread: MobileBotSupervisionThread,
  settings: Pick<ServerSettings, "botEnabled" | "botThreadId">,
): boolean {
  return (
    settings.botEnabled === true &&
    settings.botThreadId !== thread.id &&
    isMobileBotSupervisionThreadEligible(thread)
  );
}

export function isMobileThreadSupervisedByBot(
  threadId: ThreadId,
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
): boolean {
  if (settings.botExcludedThreadIds.includes(threadId)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(threadId);
}

export function buildMobileBotSupervisionPatch(
  settings: Pick<
    ServerSettings,
    "botGlobalSupervision" | "botExcludedThreadIds" | "botWatchedThreadIds"
  >,
  threadId: ThreadId,
  action: "pause" | "resume",
): Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds"> {
  if (action === "pause") {
    const botWatchedThreadIds = settings.botWatchedThreadIds.filter((id) => id !== threadId);
    const botExcludedThreadIds = settings.botGlobalSupervision
      ? settings.botExcludedThreadIds.includes(threadId)
        ? [...settings.botExcludedThreadIds]
        : [...settings.botExcludedThreadIds, threadId]
      : [...settings.botExcludedThreadIds];
    return { botExcludedThreadIds, botWatchedThreadIds };
  }
  const botExcludedThreadIds = settings.botExcludedThreadIds.filter((id) => id !== threadId);
  const botWatchedThreadIds = settings.botWatchedThreadIds.includes(threadId)
    ? [...settings.botWatchedThreadIds]
    : [...settings.botWatchedThreadIds, threadId];
  return { botExcludedThreadIds, botWatchedThreadIds };
}

/** The workspace directory the server gives a project that exists only to host the bot. */
const BOT_WORKSPACE_ROOT = /(?:^|[/\\])bot[/\\]?$/i;

export function filterMobileNonBotProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot"> & {
    readonly isScratch?: boolean;
  },
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const botProjectKeys = new Set<string>();
  const nonBotProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (isMobileBotThread(thread, serverConfigs)) {
      botProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    } else if (thread.archivedAt === null) {
      nonBotProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey(project.environmentId, project.id);
    if (nonBotProjectKeys.has(key)) return true;
    if (botProjectKeys.has(key)) return false;
    // The bot's fallback project can outlive its thread snapshot; hide it by path as well.
    return !BOT_WORKSPACE_ROOT.test(project.workspaceRoot);
  });
}

export function summarizeMobileBotStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): MobileBotStatus {
  const { environmentId, settings, threads } = input;
  let botThread: EnvironmentThreadShell | null = null;
  let pendingSupervisedCount = 0;
  let workingSupervisedCount = 0;

  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    if (settings.botThreadId !== null && thread.id === settings.botThreadId) {
      botThread = thread;
      continue;
    }
    if (
      !isMobileBotSupervisionThreadEligible(thread) ||
      settings.botExcludedThreadIds.includes(thread.id)
    ) {
      continue;
    }
    const supervised =
      settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
    if (!supervised) continue;

    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      pendingSupervisedCount += 1;
    } else if (isThreadWorking(thread)) {
      workingSupervisedCount += 1;
    }
  }

  return {
    botThread,
    botNeedsInput: Boolean(
      botThread && (botThread.hasPendingApprovals || botThread.hasPendingUserInput),
    ),
    botWorking: Boolean(botThread && isThreadWorking(botThread)),
    pendingSupervisedCount,
    workingSupervisedCount,
  };
}
