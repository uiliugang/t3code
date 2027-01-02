import { describe, expect, it } from "vite-plus/test";

import {
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  setBotDetailsItem,
} from "../bot/botDetailsItems";
import {
  moveThreadDetailsBlock,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

describe("thread details items", () => {
  it.each([
    {
      legacy: true,
      items: { usage: false, repositories: false },
      usage: false,
      context: true,
      gitActions: true,
    },
    {
      legacy: false,
      items: { usage: true, retired: false, gitActions: false },
      usage: true,
      context: false,
      gitActions: false,
    },
  ])("resolves Usage and Context from overrides and the retired Labs flag: %o", (row) => {
    const visibility = resolveThreadDetailsVisibility({
      threadDetailsItems: row.items,
      threadDetailsUsageEnabled: row.legacy,
    });
    expect(visibility.usage).toBe(row.usage);
    expect(visibility.context).toBe(row.context);
    expect(visibility.servers).toBe(true);
    expect(visibility.gitActions).toBe(row.gitActions);
    expect(visibility.repositories).toBe(false);
  });

  it.each([{}, { gitActions: false }])(
    "keeps Repositories where it was when Git actions changes: %o",
    (items) => {
      const settings = { threadDetailsItems: items, threadDetailsUsageEnabled: false };
      const before = resolveThreadDetailsVisibility(settings);
      const gitActions = THREAD_DETAILS_ITEMS.find((item) => item.id === "gitActions")!;
      const after = resolveThreadDetailsVisibility({
        ...settings,
        threadDetailsItems: setThreadDetailsItem(settings, gitActions, !before.gitActions),
      });
      expect(after.gitActions).toBe(!before.gitActions);
      expect(after.repositories).toBe(before.repositories);
    },
  );

  it("orders blocks from the saved list, keeping unknown ids out and missing ones near their default neighbor", () => {
    expect(
      resolveThreadDetailsOrder({
        threadDetailsOrder: ["relationships", "retired", "environment", "branch", "relationships"],
      }),
    ).toEqual([
      "relationships",
      "tasks",
      "usage",
      "context",
      "machineLoad",
      "environment",
      "workspace",
      "openIn",
      "scripts",
      "branch",
      "git",
      "repositories",
      "servers",
      "automations",
    ]);
  });

  it("saves an order equal to the default as empty", () => {
    const order = resolveThreadDetailsOrder({ threadDetailsOrder: [] });
    const moved = moveThreadDetailsBlock(order, "usage", "environment");
    expect(moved[0]).toBe("usage");
    expect(
      moveThreadDetailsBlock(
        resolveThreadDetailsOrder({ threadDetailsOrder: moved }),
        "usage",
        "tasks",
      ),
    ).toEqual([]);
    expect(moveThreadDetailsBlock(order, "environment", "workspace").slice(0, 2)).toEqual([
      "workspace",
      "environment",
    ]);
  });
});

describe("bot details items", () => {
  it("resolves visibility and stores only non-default overrides", () => {
    const defaults = resolveBotDetailsVisibility({ botDetailsItems: {} });
    expect(defaults).toEqual({
      supervisedThreads: true,
      inbox: true,
      lineage: false,
      automations: false,
      tasks: false,
      machineLoad: false,
    });

    const inboxItem = BOT_DETAILS_ITEMS.find((item) => item.id === "inbox")!;
    const hidden = setBotDetailsItem({ botDetailsItems: {} }, inboxItem, false);
    expect(hidden).toEqual({ inbox: false });
    expect(resolveBotDetailsVisibility({ botDetailsItems: hidden }).inbox).toBe(false);
    expect(setBotDetailsItem({ botDetailsItems: hidden }, inboxItem, true)).toEqual({});
  });

  it("orders Bot blocks independently and saves default order as empty", () => {
    expect(
      resolveBotDetailsOrder({
        botDetailsOrder: ["machineLoad", "retired", "lineage", "machineLoad"],
      }),
    ).toEqual(["supervisedThreads", "inbox", "machineLoad", "lineage", "automations", "tasks"]);

    const order = resolveBotDetailsOrder({ botDetailsOrder: [] });
    const moved = moveBotDetailsBlock(order, "machineLoad", "lineage");
    expect(moved).toEqual([
      "supervisedThreads",
      "inbox",
      "machineLoad",
      "lineage",
      "automations",
      "tasks",
    ]);
    expect(
      moveBotDetailsBlock(
        resolveBotDetailsOrder({ botDetailsOrder: moved }),
        "machineLoad",
        "tasks",
      ),
    ).toEqual([]);

    const missionGroup = ["supervisedThreads", "inbox"] as const;
    const movedDown = moveBotDetailsBlock(order, "supervisedThreads", "machineLoad", missionGroup);
    expect(movedDown).toEqual([
      "lineage",
      "automations",
      "tasks",
      "machineLoad",
      "supervisedThreads",
      "inbox",
    ]);
    const movedUp = moveBotDetailsBlock(
      resolveBotDetailsOrder({ botDetailsOrder: movedDown }),
      "supervisedThreads",
      "lineage",
      missionGroup,
    );
    expect(movedUp).toEqual([]);
    const crossedDown = moveBotDetailsBlock(
      ["machineLoad", "supervisedThreads", "inbox", "lineage", "automations", "tasks"],
      "machineLoad",
      "supervisedThreads",
      missionGroup,
    );
    expect(crossedDown).toEqual([
      "supervisedThreads",
      "inbox",
      "machineLoad",
      "lineage",
      "automations",
      "tasks",
    ]);

    const crossedSplit = moveBotDetailsBlock(
      ["tasks", "supervisedThreads", "lineage", "automations", "machineLoad", "inbox"],
      "tasks",
      "supervisedThreads",
      missionGroup,
    );
    expect(crossedSplit).toEqual([
      "supervisedThreads",
      "inbox",
      "tasks",
      "lineage",
      "automations",
      "machineLoad",
    ]);
  });
});
