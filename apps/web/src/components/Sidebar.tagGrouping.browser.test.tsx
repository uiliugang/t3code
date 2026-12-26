import "~/index.css";
import {
  buildSidebarGroupedSections,
  computeScratchTagDropUpdate,
  TAG_GROUP_PREVIEW_COUNT,
} from "@t3tools/client-runtime/state/sidebar-tag-projection";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  RunId,
  SourceControlProviderKind,
  TagId,
  ThreadId,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { SidebarTagGroupHeader } from "./sidebar/SidebarTagGroupHeader";
import { ScratchThreadTagDialog } from "./ScratchThreadTagDialog";

const ENV_A = EnvironmentId.make("env-a");
const TAG_A = TagId.make("11111111-1111-4111-8111-111111111111");
const TAG_B = TagId.make("22222222-2222-4222-8222-222222222222");
const TAG_C = TagId.make("33333333-3333-4333-8333-333333333333");
const NOW = IsoDateTime.make("2026-12-24T00:00:00.000Z");

const TAGS: TagEntity[] = [
  {
    id: TAG_A,
    name: "Alpha",
    normalizedName: "alpha",
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  },
  {
    id: TAG_B,
    name: "Beta",
    normalizedName: "beta",
    color: "emerald",
    sortOrder: 1,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  },
  {
    id: TAG_C,
    name: "PinnedEmpty",
    normalizedName: "pinnedempty",
    color: "amber",
    sortOrder: 2,
    pinnedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  },
];

const tagRegistry = deriveMergedTagRegistry([
  {
    tags: TAGS,
    repositoryTags: [
      {
        repositoryKey: "repo:shared",
        tagId: TAG_A,
        updatedAt: NOW,
        updatedByEnvironmentId: ENV_A,
        deletedAt: null,
      },
      {
        repositoryKey: "repo:shared",
        tagId: TAG_B,
        updatedAt: NOW,
        updatedByEnvironmentId: ENV_A,
        deletedAt: null,
      },
    ],
  },
]);

describe("Sidebar tag grouping integration", () => {
  it("dedupes unread/attention counts across multi-homed occurrences, keeps pinned empty tags, and switches to single-home", () => {
    const project = {
      environmentId: ENV_A,
      id: ProjectId.make("p1"),
      title: "shared-repo",
      workspaceRoot: "/work/shared",
      repositoryIdentity: {
        canonicalKey: "repo:shared",
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "repo:shared" },
        name: "shared-repo",
        provider: SourceControlProviderKind.make("github"),
        displayName: "shared-repo",
        rootPath: "/work/shared",
      },
    };
    const thread = {
      environmentId: ENV_A,
      id: ThreadId.make("t1"),
      projectId: project.id,
      updatedAt: NOW,
      latestUserMessageAt: NOW,
      latestRun: {
        runId: RunId.make("r1"),
        status: "completed" as const,
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: NOW,
        assistantMessageId: null,
      },
      runtime: null,
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      pendingGuestMessageCount: 0,
      blockedOnThreadWait: false,
      connectionPhase: "connected" as const,
      remoteWorking: false,
      pendingBackgroundTasks: [],
      lastVisitedAt: null,
    };

    const multi = buildSidebarGroupedSections({
      threads: [thread],
      projects: [project],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
      isUnread: () => true,
    });

    expect(multi.sections.map((section) => section.tagId)).toEqual([TAG_C, TAG_A, TAG_B]);
    expect(multi.visibleOccurrences).toHaveLength(2);
    expect(multi.visibleOccurrences[0]!.occurrenceKey).not.toBe(
      multi.visibleOccurrences[1]!.occurrenceKey,
    );
    expect(multi.dedupedUnreadCount).toBe(1);
    expect(multi.dedupedAttentionCount).toBe(1);

    const single = buildSidebarGroupedSections({
      threads: [thread],
      projects: [project],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "single",
      isUnread: () => true,
    });
    expect(single.visibleOccurrences).toHaveLength(1);
    expect(single.visibleOccurrences[0]!.primaryTagId).toBe(TAG_A);
    expect(single.visibleOccurrences[0]!.secondaryTagIds).toEqual([TAG_B]);
    expect(TAG_GROUP_PREVIEW_COUNT).toBe(20);
  });

  it("applies replace-source semantics on scratch thread drops", () => {
    expect(computeScratchTagDropUpdate([TAG_A, TAG_B], TAG_A, TAG_C)).toEqual([TAG_C, TAG_B]);
    expect(computeScratchTagDropUpdate([TAG_A, TAG_B], TAG_A, null)).toEqual([TAG_B]);
    expect(computeScratchTagDropUpdate([], null, TAG_C)).toEqual([TAG_C]);
  });

  it("renders tag header with pin, count, status dot, aligns hover + on the far right, and separates + on touch", async () => {
    const onToggle = vi.fn();
    const onNewThread = vi.fn();
    await using screen = await render(
      <div className="w-64">
        <button type="button" data-testid="outside-hover-sink">
          Outside
        </button>
        <ul>
          <SidebarTagGroupHeader
            groupKey={`tag:${TAG_C}`}
            kind="tag"
            tagId={TAG_C}
            tag={TAGS[2]!}
            repositoryKey={null}
            label="PinnedEmpty"
            pinned
            collapsed={false}
            totalCount={0}
            dot="attention"
            onToggle={onToggle}
            onNewThread={onNewThread}
          />
        </ul>
      </div>,
    );

    await expect.element(page.getByText("PinnedEmpty", { exact: true })).toBeVisible();
    await expect.element(page.getByTestId("sidebar-tag-group-header")).not.toHaveTextContent("#");
    await expect.element(page.getByTestId("sidebar-tag-group-count")).toHaveTextContent("0");
    await expect
      .element(page.getByTestId("sidebar-tag-group-dot"))
      .toHaveAttribute("data-dot-kind", "attention");

    const toggleButton = screen.getByRole("button", { expanded: true }).element();
    const chevron = page.getByTestId("sidebar-tag-group-chevron").element();
    const trailingGroup = chevron.parentElement!;
    const newThreadButton = page.getByRole("button", { name: "New thread in PinnedEmpty" });
    const newThreadWrapper = newThreadButton.element().parentElement!;

    // Clicking the header label toggles collapse/expand and moving away keeps trailing indicators visible.
    await userEvent.click(page.getByText("PinnedEmpty", { exact: true }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onNewThread).not.toHaveBeenCalled();
    await userEvent.hover(page.getByTestId("outside-hover-sink"));
    await vi.waitFor(() => {
      expect(getComputedStyle(trailingGroup).opacity).toBe("1");
      expect(getComputedStyle(newThreadWrapper).opacity).toBe("0");
    });

    // Hovering on desktop fades trailing indicators and places + centered over the far-right chevron slot.
    await userEvent.hover(toggleButton);
    await vi.waitFor(() => {
      expect(getComputedStyle(trailingGroup).opacity).toBe("0");
      expect(getComputedStyle(newThreadWrapper).opacity).toBe("1");
    });
    const chevronRect = chevron.getBoundingClientRect();
    const newThreadRect = newThreadButton.element().getBoundingClientRect();
    const chevronCenterX = chevronRect.left + chevronRect.width / 2;
    const chevronCenterY = chevronRect.top + chevronRect.height / 2;
    const newThreadCenterX = newThreadRect.left + newThreadRect.width / 2;
    const newThreadCenterY = newThreadRect.top + newThreadRect.height / 2;
    expect(Math.abs(newThreadCenterX - chevronCenterX)).toBeLessThanOrEqual(1);
    expect(Math.abs(newThreadCenterY - chevronCenterY)).toBeLessThanOrEqual(1);

    await userEvent.click(newThreadButton);
    expect(onNewThread).toHaveBeenCalledWith(TAG_C, null);
    expect(onToggle).toHaveBeenCalledTimes(1);

    // Keyboard focus on toggleButton keeps trailing indicators visible; Tab to + reveals + instead.
    await userEvent.hover(page.getByTestId("outside-hover-sink"));
    await userEvent.click(page.getByTestId("outside-hover-sink"));
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(toggleButton);
    await vi.waitFor(() => {
      expect(getComputedStyle(trailingGroup).opacity).toBe("1");
      expect(getComputedStyle(newThreadWrapper).opacity).toBe("0");
    });
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(newThreadButton.element());
    await vi.waitFor(() => {
      expect(getComputedStyle(trailingGroup).opacity).toBe("0");
      expect(getComputedStyle(newThreadWrapper).opacity).toBe("1");
    });

    onNewThread.mockClear();
    const plusButton = page.getByRole("button", { name: "New thread in PinnedEmpty" }).element();
    plusButton.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(onNewThread).toHaveBeenCalledWith(TAG_C, null, { forcePicker: true });

    const touch = async (enabled: boolean) => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
    };
    await touch(true);
    await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
    const touchToggleRect = toggleButton.getBoundingClientRect();
    const touchChevronHit = document
      .elementFromPoint(
        touchToggleRect.right - 10,
        touchToggleRect.top + touchToggleRect.height / 2,
      )
      ?.closest("button");
    expect(touchChevronHit).toBe(toggleButton);
  });

  it("allows multi-selecting or clearing tags in ScratchThreadTagDialog", async () => {
    const onSave = vi.fn();
    await using screen = await render(
      <ScratchThreadTagDialog
        open
        initialTagIds={[TAG_A]}
        availableTags={TAGS}
        onOpenChange={() => {}}
        onSave={onSave}
      />,
    );

    await userEvent.click(page.getByRole("option", { name: "#Beta" }));
    await userEvent.click(page.getByRole("button", { name: "Save tags" }));
    expect(onSave).toHaveBeenCalledWith([TAG_A, TAG_B]);
    void screen;
  });
});
