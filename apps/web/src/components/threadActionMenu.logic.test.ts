import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFirstMateSupervisionPatch,
  filterNonFirstMateProjects,
  isThreadSupervisedByFirstMate,
} from "../lib/firstMate";
import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("exposes pause and resume First Mate supervision actions and respects manage permission", () => {
    const pauseItems = buildThreadActionMenuItems({
      ...baseState,
      firstMateSupervision: { isSupervised: true, canManage: true },
    });
    expect(pauseItems.find((item) => item.id === "first-mate:pause")).toMatchObject({
      id: "first-mate:pause",
      label: "Pause First Mate supervision",
      icon: "eye-off",
      disabled: false,
    });
    expect(pauseItems.find((item) => item.id === "first-mate:resume")).toBeUndefined();

    const resumeItems = buildThreadActionMenuItems({
      ...baseState,
      firstMateSupervision: { isSupervised: false, canManage: false },
    });
    expect(resumeItems.find((item) => item.id === "first-mate:resume")).toMatchObject({
      id: "first-mate:resume",
      label: "Resume First Mate supervision",
      icon: "compass",
      disabled: true,
    });
    expect(resumeItems.find((item) => item.id === "first-mate:pause")).toBeUndefined();
  });

  it("computes pause and resume supervision patches for global and opt-in modes", () => {
    const threadA = ThreadId.make("thread-a");
    const threadB = ThreadId.make("thread-b");

    const globalSettings = {
      firstMateGlobalSupervision: true,
      firstMateExcludedThreadIds: [],
      firstMateWatchedThreadIds: [threadA, threadB],
    };
    const pausedGlobal = buildFirstMateSupervisionPatch(globalSettings, threadA, "pause");
    expect(pausedGlobal).toEqual({
      firstMateExcludedThreadIds: [threadA],
      firstMateWatchedThreadIds: [threadB],
    });
    expect(isThreadSupervisedByFirstMate(threadA, { ...globalSettings, ...pausedGlobal })).toBe(
      false,
    );

    const resumedGlobal = buildFirstMateSupervisionPatch(
      { ...globalSettings, ...pausedGlobal },
      threadA,
      "resume",
    );
    expect(resumedGlobal).toEqual({
      firstMateExcludedThreadIds: [],
      firstMateWatchedThreadIds: [threadB, threadA],
    });
    expect(isThreadSupervisedByFirstMate(threadA, { ...globalSettings, ...resumedGlobal })).toBe(
      true,
    );

    const optInSettings = {
      firstMateGlobalSupervision: false,
      firstMateExcludedThreadIds: [threadA],
      firstMateWatchedThreadIds: [threadB],
    };
    const resumedOptIn = buildFirstMateSupervisionPatch(optInSettings, threadA, "resume");
    expect(resumedOptIn).toEqual({
      firstMateExcludedThreadIds: [],
      firstMateWatchedThreadIds: [threadB, threadA],
    });
    expect(isThreadSupervisedByFirstMate(threadA, { ...optInSettings, ...resumedOptIn })).toBe(
      true,
    );

    const pausedOptIn = buildFirstMateSupervisionPatch(
      { ...optInSettings, ...resumedOptIn },
      threadA,
      "pause",
    );
    expect(pausedOptIn).toEqual({
      firstMateExcludedThreadIds: [],
      firstMateWatchedThreadIds: [threadB],
    });
    expect(isThreadSupervisedByFirstMate(threadA, { ...optInSettings, ...pausedOptIn })).toBe(
      false,
    );
  });

  it("excludes standalone First Mate projects from new-thread project lists", () => {
    const envId = EnvironmentId.make("env:local");
    const fmProjectId = ProjectId.make("proj:first-mate");
    const appProjectId = ProjectId.make("proj:app");
    const fmThreadId = ThreadId.make("first-mate:1");
    const appThreadId = ThreadId.make("thread:app:1");
    const serverConfigs = new Map([
      [
        envId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            firstMateEnabled: true,
            firstMateThreadId: fmThreadId,
          },
        },
      ],
    ]);
    const filtered = filterNonFirstMateProjects(
      [
        {
          environmentId: envId,
          id: fmProjectId,
          title: "First Mate",
          workspaceRoot: "/Users/dev/.t3/first-mate",
        },
        {
          environmentId: envId,
          id: appProjectId,
          title: "server",
          workspaceRoot: "/Users/dev/code/server",
        },
      ],
      [
        { environmentId: envId, id: fmThreadId, projectId: fmProjectId, archivedAt: null },
        { environmentId: envId, id: appThreadId, projectId: appProjectId, archivedAt: null },
      ],
      serverConfigs,
    );
    expect(filtered.map((project) => project.id)).toEqual([appProjectId]);
  });
});
