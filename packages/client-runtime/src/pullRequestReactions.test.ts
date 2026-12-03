import { type PullRequestReaction, type PullRequestReactionContent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { translateUi } from "@t3tools/shared/uiLocale";

import {
  applyPendingPullRequestReactions,
  pullRequestReactionTooltip,
  retainPendingPullRequestReactions,
} from "./pullRequestReactions.ts";

function reaction(overrides: Partial<PullRequestReaction> = {}): PullRequestReaction {
  return {
    content: "heart",
    count: 1,
    actors: ["octocat"],
    viewerHasReacted: false,
    ...overrides,
  };
}

it("localizes reaction text while preserving actor logins and the English wording", () => {
  const value = reaction({ count: 5, actors: ["Summary", "liugang59"], viewerHasReacted: true });
  expect(pullRequestReactionTooltip(value)).toBe(
    "You, Summary, liugang59, and 2 others reacted with heart emoji",
  );
  const t = translateUi.bind(null, "zh-CN");
  expect(pullRequestReactionTooltip(value, t)).toBe(
    "你, Summary, liugang59，以及2 位其他用户 使用爱心表情回应",
  );
  expect(pullRequestReactionTooltip(reaction({ actors: ["You"] }), t)).toBe("You 使用爱心表情回应");
});

describe("pending reactions", () => {
  const pending = (entries: ReadonlyArray<readonly [PullRequestReactionContent, boolean]>) =>
    new Map(entries.map(([content, reacted]) => [content, { reacted }] as const));

  it("adds a reaction nobody had yet, in picker order", () => {
    const applied = applyPendingPullRequestReactions(
      [reaction({ content: "rocket", count: 2, actors: ["a", "b"] })],
      pending([["thumbs-up", true]]),
    );
    expect(applied).toEqual([
      { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      { content: "rocket", count: 2, actors: ["a", "b"], viewerHasReacted: false },
    ]);
  });

  it("joins and leaves an existing reaction, and drops the pill nobody is left on", () => {
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"] })],
        pending([["heart", true]]),
      ),
    ).toEqual([{ content: "heart", count: 3, actors: ["a", "b"], viewerHasReacted: true }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"], viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([{ content: "heart", count: 1, actors: ["a", "b"], viewerHasReacted: false }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 1, viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([]);
  });

  it("ignores a pending state the host has already caught up with", () => {
    const reactions = [reaction({ count: 3, viewerHasReacted: true })];
    expect(applyPendingPullRequestReactions(reactions, pending([["heart", true]]))).toEqual(
      reactions,
    );
    expect(applyPendingPullRequestReactions([], pending([["heart", false]]))).toEqual([]);
  });

  it("keeps only unsaved toggles the host has not reported yet", () => {
    const retained = retainPendingPullRequestReactions(
      [reaction({ viewerHasReacted: true }), reaction({ content: "rocket" })],
      new Map([
        ["heart", { reacted: true }],
        ["rocket", { reacted: true }],
        ["eyes", { reacted: true, saved: true }],
        ["laugh", { reacted: false }],
      ]),
    );
    expect([...retained]).toEqual([["rocket", { reacted: true }]]);
  });
});
