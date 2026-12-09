import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { recordServerClock } from "./clock.ts";

import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent, remote-delegate, and departed threads", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("remote-delegate", "Model task", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-parent"),
          threadId: ThreadId.make("parent"),
          title: "Model task",
        },
      }),
      shell("departed", "Model handoff", {
        handoff: {
          handoffId: "h-1",
          state: "departed",
          environmentId: EnvironmentId.make("env-dest"),
          label: "Dest",
          threadId: ThreadId.make("dest"),
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("offers the composer thread's own used side chats, but not other threads' side chats", () => {
  const sideChatOf = (parent: string) => ({
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    sideChat: true,
  });
  const latestUserMessageAt = "2026-10-22T00:00:00.000Z";
  const items = matchComposerThreadItems({
    shells: [
      shell("mine", "Why is the build slow?", { lineage: sideChatOf("main"), latestUserMessageAt }),
      shell("unused", "Slow side chat", { lineage: sideChatOf("main") }),
      shell("theirs", "Why is the test slow?", {
        lineage: sideChatOf("other"),
        latestUserMessageAt,
      }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: ThreadId.make("main"),
    query: "slow",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, description }) => ({ id: thread.threadId, description }))).toEqual([
    { id: "mine", description: "Local machine · Side chat · Ready · Last active 1d ago" },
  ]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", {
        environmentId: vps,
        latestRun: {
          runId: RunId.make("run-deploy"),
          status: "completed",
          requestedAt: "2026-10-22T20:00:00.000Z",
          startedAt: "2026-10-22T20:01:00.000Z",
          completedAt: "2026-10-22T23:50:00.000Z",
          assistantMessageId: null,
        },
      }),
      shell("working", "Deploy script", {
        environmentId: vps,
        updatedAt: "2026-10-22T23:59:00.000Z",
        latestUserMessageAt: "2026-10-22T20:00:00.000Z",
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-working"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-10-22T23:59:00.000Z",
        },
        latestRun: {
          runId: RunId.make("run-working"),
          status: "running",
          requestedAt: "2026-10-22T20:00:00.000Z",
          startedAt: "2026-10-22T20:01:00.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
      }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    environmentLabel: "Gmac Air",
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "working" },
      label: "Deploy script",
      description: "Hetzner VPS · Running · Last active 1m ago",
    },
    {
      thread: { environmentId, threadId: "here" },
      label: "Deploy script",
      description: "Gmac Air · Ready · Created 22d ago",
    },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Hetzner VPS · Completed · Last active 10m ago",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread }) => thread)).toEqual([
    { environmentId: vps, threadId: "same" },
  ]);
});

it.each([3_600_000, -3_600_000])(
  "corrects each machine's activity time with a %i ms clock offset",
  (offset) => {
    const remoteEnvironmentId = EnvironmentId.make(`env-clock-offset-${offset}`);
    const now = Date.parse("2026-10-23T12:00:00.000Z");
    recordServerClock(remoteEnvironmentId, {
      serverTimeMs: now + offset,
      requestedAtMs: now,
      receivedAtMs: now,
    });
    try {
      const items = matchComposerThreadItems({
        shells: [
          shell("local", "Deploy locally", { updatedAt: "2026-10-23T11:45:00.000Z" }),
          shell("remote", "Deploy remotely", {
            environmentId: remoteEnvironmentId,
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now + offset - 5 * 60_000)),
          }),
        ],
        environmentId,
        linkedEnvironments: new Map([[remoteEnvironmentId, "Clock host"]]),
        excludeThreadId: null,
        query: "deploy",
        now,
      });
      expect(new Map(items.map((item) => [item.thread.threadId, item.description]))).toEqual(
        new Map([
          ["local", "Local machine · Ready · Last active 15m ago"],
          ["remote", "Clock host · Ready · Last active 5m ago"],
        ]),
      );
    } finally {
      recordServerClock(remoteEnvironmentId, {
        serverTimeMs: undefined,
        requestedAtMs: now,
        receivedAtMs: now,
      });
    }
  },
);

it.each([
  ["running", { hasPendingApprovals: true, hasPendingUserInput: true }, "Needs approval"],
  ["running", { hasPendingUserInput: true }, "Needs input"],
  ["running", { pendingSubagentRequest: "approval" }, "Needs approval"],
  ["running", { pendingSubagentRequest: "user_input" }, "Needs input"],
  ["running", { blockedOnThreadWait: true }, "Waiting"],
] as const)("shows %s with %o as %s", (status, overrides, label) => {
  const items = matchComposerThreadItems({
    shells: [
      shell("deploy", "Deploy script", {
        runtime: {
          status,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
        ...overrides,
      }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items[0]?.description).toBe(`Local machine · ${label} · Created 22d ago`);
});

describe("Bot mentions", () => {
  const botThreadId = ThreadId.make("bot:1");
  const bot = { threadId: botThreadId, name: "哈基米" };
  const unboundedNow = Date.parse("2026-10-23T00:00:00.000Z");
  const inputBase = {
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    now: unboundedNow,
    bot,
  } as const;

  it.each(["哈基米", "bot"])("offers %s when the Bot shell is in the window", (query) => {
    const items = matchComposerThreadItems({
      ...inputBase,
      shells: [shell("bot:1", "哈基米"), shell("other", "Unrelated thread")],
      query,
    });
    expect(items[0]).toMatchObject({
      id: "thread:env-composer:bot:1",
      isBot: true,
      label: "哈基米",
    });
    expect(items.filter((item) => item.isBot)).toHaveLength(1);
  });

  it.each(["哈基米", "bot"])(
    "offers %s even when the Bot thread falls outside the shell window",
    (query) => {
      const items = matchComposerThreadItems({
        ...inputBase,
        shells: [shell("other", "Unrelated thread")],
        query,
      });
      expect(items[0]).toEqual({
        id: "thread:env-composer:bot:1",
        type: "thread",
        thread: { environmentId, threadId: botThreadId },
        label: "哈基米",
        description: "Local machine · Bot · Ready",
        isBot: true,
      });
    },
  );

  it("names the machine in the synthesized Bot item", () => {
    const items = matchComposerThreadItems({
      ...inputBase,
      environmentLabel: "Gmac Air",
      shells: [],
      query: "bot",
    });
    expect(items[0]?.description).toBe("Gmac Air · Bot · Ready");
  });

  it("does not offer the Bot thread as a mention of itself", () => {
    const items = matchComposerThreadItems({
      ...inputBase,
      shells: [shell("bot:1", "哈基米"), shell("other", "Unrelated thread")],
      excludeThreadId: botThreadId,
      query: "bot",
    });
    expect(items.filter((item) => item.isBot)).toHaveLength(0);
  });
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
    const labelsFor = (label: string, query: string) =>
      matchComposerEnvironmentItems({
        environments: [
          { environmentId: EnvironmentId.make("env-other"), label, machine: "laptop" },
        ],
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query,
      }).map((item) => item.label);
    expect(labelsFor("Ada’s MacBook Pro", "ada's")).toEqual(["Ada’s MacBook Pro"]);
    expect(labelsFor("Café Mac", "cafe")).toEqual(["Café Mac"]);
  });
});
