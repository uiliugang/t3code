import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReaction,
  PullRequestReactionContent,
} from "@t3tools/contracts";

export function canReactPullRequestComment(
  detail: Pick<PullRequestDetail, "provider" | "capabilities">,
  comment: Pick<PullRequestComment, "kind">,
): boolean {
  return (
    detail.capabilities.reactions === true &&
    !(detail.provider === "gitcafe" && comment.kind === "review")
  );
}

export const PULL_REQUEST_REACTION_ORDER: ReadonlyArray<PullRequestReactionContent> = [
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
];

const REACTION_EMOJI: Record<PullRequestReactionContent, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};

const REACTION_NAME: Record<PullRequestReactionContent, string> = {
  "thumbs-up": "thumbs up",
  "thumbs-down": "thumbs down",
  laugh: "laugh",
  hooray: "hooray",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

export function pullRequestReactionEmoji(content: PullRequestReactionContent): string {
  return REACTION_EMOJI[content];
}

export function pullRequestReactionName(
  content: PullRequestReactionContent,
  t = translateUi.bind(null, "en"),
): string {
  return t(REACTION_NAME[content]);
}

const NAMED_ACTOR_LIMIT = 3;

function joinNames(parts: ReadonlyArray<string>, t: UiTranslator): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return t("{first} and {last}", { first: parts[0]!, last: parts[1]! });
  return t("{first}, and {last}", { first: parts.slice(0, -1).join(", "), last: parts.at(-1)! });
}

function countRemainder(count: number, named: boolean, t: UiTranslator): string {
  if (named) return t(count === 1 ? "{count} other" : "{count} others", { count });
  return t(count === 1 ? "{count} person" : "{count} people", { count });
}

/** Hosts omit the viewer from actors; add You only if count has room, since viewer login is unavailable. */
export function pullRequestReactionTooltip(
  reaction: PullRequestReaction,
  t = translateUi.bind(null, "en"),
): string {
  const viewerHasRoom = reaction.actors.length < reaction.count;
  const names =
    reaction.viewerHasReacted && viewerHasRoom
      ? [t("You"), ...reaction.actors]
      : [...reaction.actors];
  const shown = names.slice(0, Math.min(NAMED_ACTOR_LIMIT, reaction.count));
  const others = Math.max(0, reaction.count - shown.length);
  const parts = [...shown, ...(others > 0 ? [countRemainder(others, shown.length > 0, t)] : [])];
  return t("{actors} reacted with {reaction} emoji", {
    actors: joinNames(parts, t),
    reaction: pullRequestReactionName(reaction.content, t),
  });
}

/** Changes whenever the host reports different reactions, so pending overlays can reset. */
export function pullRequestReactionsSignature(
  reactions: ReadonlyArray<PullRequestReaction>,
): string {
  return reactions
    .map((reaction) => `${reaction.content}:${reaction.count}:${reaction.viewerHasReacted ? 1 : 0}`)
    .join(" ");
}

/** One toggle awaiting the host. Its identity tells it apart from a later toggle of the same reaction. */
export interface PendingPullRequestReaction {
  readonly reacted: boolean;
  /** The host saved it, so the next reactions it reports already account for it. */
  readonly saved?: boolean;
}

/** The toggles still worth showing once the host reports new reactions. */
export function retainPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>,
): ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction> {
  const reacted = new Set(
    reactions.filter((reaction) => reaction.viewerHasReacted).map((reaction) => reaction.content),
  );
  return new Map(
    [...pending].filter(
      ([content, entry]) => !entry.saved && reacted.has(content) !== entry.reacted,
    ),
  );
}

export function applyPendingPullRequestReactions(
  reactions: ReadonlyArray<PullRequestReaction>,
  pending: ReadonlyMap<PullRequestReactionContent, PendingPullRequestReaction>,
): ReadonlyArray<PullRequestReaction> {
  if (pending.size === 0) return reactions;
  const byContent = new Map(reactions.map((reaction) => [reaction.content, reaction] as const));
  for (const [content, { reacted }] of pending) {
    const current = byContent.get(content);
    if (current === undefined) {
      if (reacted) {
        byContent.set(content, { content, count: 1, actors: [], viewerHasReacted: true });
      }
      continue;
    }
    if (current.viewerHasReacted === reacted) continue;
    const count = current.count + (reacted ? 1 : -1);
    if (count <= 0) byContent.delete(content);
    else byContent.set(content, { ...current, count, viewerHasReacted: reacted });
  }
  return PULL_REQUEST_REACTION_ORDER.flatMap((content) => byContent.get(content) ?? []);
}
