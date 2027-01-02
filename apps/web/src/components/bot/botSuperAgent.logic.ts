import type { EnvironmentId, EnvironmentMachineKind, ThreadId } from "@t3tools/contracts";
import { messageMentionsBot } from "@t3tools/shared/botMention";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export {
  contractLinePreview,
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  parseLaneContract,
  rankWatchdogTargets,
  watchdogHealthRank,
  watchdogTone,
  withBotTarget,
  type LaneContractSummary,
  type WatchdogTone,
} from "@t3tools/client-runtime/bot";
export { rankBotRouterInboxItems as rankInboxItems } from "@t3tools/client-runtime/bot-inbox";

/**
 * Keeps the Daily Brief bottom handoff target picker responsive even when a top machine filter is
 * active: selecting another machine updates the handoff target and syncs the active machine filter.
 */
export function applyBotBriefHandoffSelection(input: {
  readonly activeFilterEnvId: EnvironmentId | null;
  readonly selectedHandoffEnvId: EnvironmentId;
}): {
  readonly nextFilterEnvId: EnvironmentId | null;
  readonly nextHandoffEnvId: EnvironmentId;
} {
  return {
    nextFilterEnvId: input.activeFilterEnvId !== null ? input.selectedHandoffEnvId : null,
    nextHandoffEnvId: input.selectedHandoffEnvId,
  };
}

export function formatBotBriefMastheadLead(
  input: {
    readonly runningCount: number;
    readonly pendingCount: number;
    readonly settledSessionCount: number;
    readonly botName: string;
  },
  resolve: MessageResolver = mSource,
): string {
  const { runningCount, pendingCount, settledSessionCount, botName } = input;
  if (pendingCount > 0 && runningCount > 0) {
    return resolve(
      msg`Moving ${plural(
        { runningCount },
        {
          one: part`${{ runningCount }} thread`,
          other: part`${{ runningCount }} threads`,
        },
      )} forward, with ${plural(
        { pendingCount },
        {
          one: part`${{ pendingCount }} decision`,
          other: part`${{ pendingCount }} decisions`,
        },
      )} waiting for your sign-off.`,
    );
  }
  if (pendingCount > 0) {
    return resolve(
      msg`${plural(
        { count: pendingCount },
        {
          one: part`${{ count: pendingCount }} decision waiting for your sign-off.`,
          other: part`${{ count: pendingCount }} decisions waiting for your sign-off.`,
        },
      )}`,
    );
  }
  if (settledSessionCount > 0 && runningCount > 0) {
    return resolve(
      msg`All decisions cleared. ${plural(
        { count: runningCount },
        {
          one: part`${{ count: runningCount }} thread`,
          other: part`${{ count: runningCount }} threads`,
        },
      )} moving quietly in the background.`,
    );
  }
  if (runningCount > 0) {
    return resolve(
      msg`Nothing needs your call. ${plural(
        { count: runningCount },
        {
          one: part`${{ count: runningCount }} thread`,
          other: part`${{ count: runningCount }} threads`,
        },
      )} moving quietly in the background.`,
    );
  }
  if (settledSessionCount > 0) {
    return resolve(msg`All decisions cleared. ${{ name: botName }} is standing by.`);
  }
  return resolve(msg`Everything is quiet. ${{ name: botName }} is standing by.`);
}

export interface AmbientReplyTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly botName: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string | null;
}

export interface AmbientBotFallbackTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly botName: string;
}

export interface AmbientBotRouteGroup {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly botName: string;
  readonly targets: readonly AmbientReplyTarget[];
}

export type AmbientReplyRoute =
  | {
      readonly kind: "threads";
      readonly targets: readonly AmbientReplyTarget[];
    }
  | {
      readonly kind: "bot_by_environment";
      readonly groups: readonly AmbientBotRouteGroup[];
    }
  | {
      readonly kind: "default_bot";
      readonly target: AmbientBotFallbackTarget;
    }
  | {
      readonly kind: "none";
    };

export function applyAmbientSessionSelection(input: {
  readonly orderedKeys: readonly string[];
  readonly currentSelectedKeys: readonly string[];
  readonly anchorKey: string | null;
  readonly clickedKey: string;
  readonly shiftKey: boolean;
  readonly toggleKey: boolean;
}): {
  readonly selectedKeys: readonly string[];
  readonly anchorKey: string;
} {
  const { orderedKeys, currentSelectedKeys, anchorKey, clickedKey, shiftKey, toggleKey } = input;
  if (shiftKey) {
    const clickedIdx = orderedKeys.indexOf(clickedKey);
    const effectiveAnchor = anchorKey ?? currentSelectedKeys.at(-1) ?? null;
    const anchorIdx = effectiveAnchor !== null ? orderedKeys.indexOf(effectiveAnchor) : -1;
    if (clickedIdx !== -1 && anchorIdx !== -1) {
      const start = Math.min(anchorIdx, clickedIdx);
      const end = Math.max(anchorIdx, clickedIdx);
      const orderedSet = new Set(orderedKeys);
      const outside = currentSelectedKeys.filter((key) => !orderedSet.has(key));
      const range = orderedKeys.slice(start, end + 1);
      return {
        selectedKeys: [...outside, ...range],
        anchorKey: effectiveAnchor!,
      };
    }
    const next = currentSelectedKeys.includes(clickedKey)
      ? currentSelectedKeys
      : [...currentSelectedKeys, clickedKey];
    return {
      selectedKeys: next,
      anchorKey: effectiveAnchor ?? clickedKey,
    };
  }
  if (toggleKey) {
    const exists = currentSelectedKeys.includes(clickedKey);
    const next = exists
      ? currentSelectedKeys.filter((key) => key !== clickedKey)
      : [...currentSelectedKeys, clickedKey];
    return {
      selectedKeys: next,
      anchorKey: clickedKey,
    };
  }
  return {
    selectedKeys: [clickedKey],
    anchorKey: clickedKey,
  };
}

function textMentionsAmbientBot(input: {
  readonly text: string;
  readonly botNames: readonly string[];
  readonly environmentId: EnvironmentId;
}): boolean {
  if (!input.text.includes("@")) return false;
  const uniqueNames = new Set<string>();
  for (const name of input.botNames) {
    const trimmed = name.trim();
    if (trimmed.length > 0) uniqueNames.add(trimmed);
  }
  if (uniqueNames.size === 0) uniqueNames.add("Bot");
  for (const botName of uniqueNames) {
    if (
      messageMentionsBot({
        text: input.text,
        botName,
        botThreadId: null,
        environmentId: input.environmentId,
      })
    ) {
      return true;
    }
  }
  return false;
}

export function groupAmbientTargetsByEnvironment(
  targets: readonly AmbientReplyTarget[],
): readonly AmbientBotRouteGroup[] {
  const groupsByEnv = new Map<
    EnvironmentId,
    {
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly machineKind: EnvironmentMachineKind;
      readonly botName: string;
      readonly targets: AmbientReplyTarget[];
    }
  >();
  for (const target of targets) {
    const existing = groupsByEnv.get(target.environmentId);
    if (existing !== undefined) {
      existing.targets.push(target);
    } else {
      groupsByEnv.set(target.environmentId, {
        environmentId: target.environmentId,
        environmentLabel: target.environmentLabel,
        machineKind: target.machineKind,
        botName: target.botName,
        targets: [target],
      });
    }
  }
  return [...groupsByEnv.values()];
}

export function resolveAmbientReplyRoute(input: {
  readonly text: string;
  readonly selectedTargets: readonly AmbientReplyTarget[];
  readonly knownBotNames: readonly string[];
  readonly fallbackBotTarget: AmbientBotFallbackTarget | null;
}): AmbientReplyRoute {
  if (input.selectedTargets.length === 0) {
    return input.fallbackBotTarget !== null
      ? { kind: "default_bot", target: input.fallbackBotTarget }
      : { kind: "none" };
  }
  const botNames = [
    ...input.selectedTargets.map((target) => target.botName),
    ...input.knownBotNames,
  ];
  const mentionsBot = textMentionsAmbientBot({
    text: input.text,
    botNames,
    environmentId: input.selectedTargets[0]!.environmentId,
  });
  if (!mentionsBot) {
    return { kind: "threads", targets: input.selectedTargets };
  }
  return {
    kind: "bot_by_environment",
    groups: groupAmbientTargetsByEnvironment(input.selectedTargets),
  };
}

export function buildAmbientBotRoutedPrompt(input: {
  readonly targets: readonly Pick<AmbientReplyTarget, "threadId" | "title" | "projectTitle">[];
  readonly text: string;
}): string {
  const trimmed = input.text.trim();
  if (input.targets.length === 0) return trimmed;
  if (input.targets.length === 1) {
    const only = input.targets[0]!;
    const parts: string[] = [];
    if (only.projectTitle) parts.push(`Project: ${only.projectTitle}`);
    if (only.title) parts.push(`Thread: ${only.title}`);
    parts.push(`Thread id: ${only.threadId}`);
    const header = `[Context: ${parts.join(" · ")}]`;
    return trimmed.length > 0 ? `${header}\n${trimmed}` : header;
  }
  const lines = input.targets.map((target) => {
    const parts: string[] = [];
    if (target.projectTitle) parts.push(`Project: ${target.projectTitle}`);
    if (target.title) parts.push(`Thread: ${target.title}`);
    parts.push(`Thread id: ${target.threadId}`);
    return `- ${parts.join(" · ")}`;
  });
  const header = `[Context threads:\n${lines.join("\n")}]`;
  return trimmed.length > 0 ? `${header}\n${trimmed}` : header;
}
