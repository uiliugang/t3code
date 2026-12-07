import type { EnvironmentId, ProjectId, ServerSettings, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { filterMobileNonBotProjects, isMobileBotThread, mobileWechatHeader } from "./bot.logic";

const ENVIRONMENT_ID = "env-1" as EnvironmentId;

function serverConfigs(settings: {
  readonly botEnabled: boolean;
  readonly botThreadId: string | null;
}) {
  return new Map([[ENVIRONMENT_ID, { settings: settings as unknown as ServerSettings }]]);
}

function thread(id: string, projectId: string, archivedAt: string | null = null) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ThreadId,
    projectId: projectId as ProjectId,
    archivedAt,
  };
}

function project(id: string, workspaceRoot: string) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ProjectId,
    title: id,
    workspaceRoot,
  };
}

describe("mobileWechatHeader", () => {
  const state = (
    overrides: Partial<NonNullable<Parameters<typeof mobileWechatHeader>[0]["state"]>> = {},
  ) => ({
    botId: "wechat-bot",
    enabled: true,
    activated: true,
    status: "connected" as const,
    ...overrides,
  });

  it("hides WeChat when the setting or the permission is off", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: false,
        canMutateWechat: true,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "hidden" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: false,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "hidden" });
  });

  it("offers pairing until WeChat has a bot id", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: null,
      }),
    ).toEqual({ kind: "connect" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state({ botId: null }),
      }),
    ).toEqual({ kind: "connect" });
  });

  it("reports paused before the binding state", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state({ enabled: false }),
      }),
    ).toEqual({ kind: "status", status: "paused" });
  });

  it("reports a connected WeChat that is not bound to this bot", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state(),
      }),
    ).toEqual({ kind: "status", status: "not-bound" });
  });

  it("reports connected, awaiting activation and offline states", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "status", status: "connected" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state({ activated: false, status: "scanned" }),
      }),
    ).toEqual({ kind: "status", status: "awaiting-activation" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state({ status: "offline" }),
      }),
    ).toEqual({ kind: "status", status: "offline" });
  });
});

describe("isMobileBotThread", () => {
  it("hides the configured bot thread even when the bot switch is off", () => {
    expect(
      isMobileBotThread(
        thread("thread-1", "project-1"),
        serverConfigs({
          botEnabled: false,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(true);
  });

  it("hides internal bot: threads without any server config", () => {
    expect(isMobileBotThread(thread("bot:123", "project-1"), new Map())).toBe(true);
  });

  it("keeps ordinary threads and archived bot threads visible", () => {
    expect(
      isMobileBotThread(
        thread("thread-2", "project-1"),
        serverConfigs({
          botEnabled: true,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(false);
    expect(isMobileBotThread(thread("bot:123", "project-1", "2026-01-01"), new Map())).toBe(false);
  });
});

describe("filterMobileNonBotProjects", () => {
  const projects = [
    project("normal", "/work/normal"),
    project("bot-project", "/work/bot-project"),
    project("orphan-bot-project", "/work/bot"),
  ];
  const threads = [thread("thread-1", "normal"), thread("bot:123", "bot-project")];

  it("drops the bot project and its orphaned bot workspace while the bot is enabled", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: true, botThreadId: "bot:123" as ThreadId }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("still drops them after the bot switch is turned off", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("keeps a bot-named workspace that has an ordinary active thread", () => {
    expect(
      filterMobileNonBotProjects(
        [project("real-bot", "/work/bot")],
        [thread("thread-1", "real-bot")],
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["real-bot"]);
  });
});
