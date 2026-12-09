import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { memo, useRef } from "react";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  canAcceptBotSupervisionDrop,
  isBotSupervisionEligible,
  isBotSupervisionThreadEligible,
  type BotSupervisionThread,
} from "../../lib/bot";
import { createBotSupervisionUpdates } from "../../lib/botSupervisionUpdates";
import {
  botSupervisionDragSourceProps,
  botSupervisionDropTargetProps,
  dropBotSupervision,
  endBotSupervisionDrag,
  moveBotSupervisionDrag,
  startBotSupervisionPointerDrag,
  useBotSupervisionDragGhost,
  useBotSupervisionDrop,
  type BotSupervisionDragPayload,
  type BotSupervisionDropTargetMeta,
} from "./botSupervisionDrag";

const ENVIRONMENT_ID = "environment-local" as EnvironmentId;
const PAYLOAD: BotSupervisionDragPayload = {
  environmentId: ENVIRONMENT_ID,
  botName: "Qixi",
  botIcon: "cat",
};

const ConversationDropHarness = memo(function ConversationDropHarness({
  targetKey,
  drops,
  meta,
}: {
  targetKey: string;
  drops: Map<string, Array<BotSupervisionDragPayload>>;
  meta?: Partial<BotSupervisionDropTargetMeta> | undefined;
}) {
  const targetRef = useRef<HTMLDivElement | null>(null);
  const ghost = useBotSupervisionDragGhost();
  useBotSupervisionDrop(targetRef, ENVIRONMENT_ID, targetKey, (payload, isActive) => {
    if (!isActive()) return;
    drops.get(targetKey)?.push(payload);
  });
  return (
    <div
      ref={targetRef}
      data-testid="conversation-drop-zone"
      data-over-key={ghost?.overTargetKey ?? ""}
      data-target-status={ghost?.targetStatus ?? ""}
      style={{ position: "fixed", inset: 0, width: 400, height: 300 }}
      {...botSupervisionDropTargetProps(targetKey, {
        environmentId: ENVIRONMENT_ID,
        alreadySupervised: false,
        canManage: true,
        ...meta,
      })}
    >
      <div
        data-testid="bot-badge-source"
        style={{ position: "fixed", top: 10, right: 10, width: 80, height: 32 }}
        {...botSupervisionDragSourceProps()}
      />
      <div
        data-testid="composer-box"
        style={{ position: "fixed", left: 20, top: 140, width: 320, height: 80 }}
      />
    </div>
  );
});

describe("botSupervisionDrag", () => {
  it("ignores drops on the drag source badge and delivers drops on the conversation or composer to the current thread", async () => {
    const drops = new Map<string, Array<BotSupervisionDragPayload>>([
      ["thread-a", []],
      ["thread-b", []],
    ]);

    await using screen = await render(
      <ConversationDropHarness targetKey="thread-a" drops={drops} />,
    );
    await screen.rerender(<ConversationDropHarness targetKey="thread-b" drops={drops} />);

    const badge = screen.getByTestId("bot-badge-source").element().getBoundingClientRect();
    const composer = screen.getByTestId("composer-box").element().getBoundingClientRect();
    const dropZone = screen.getByTestId("conversation-drop-zone").element();

    const badgePoint = {
      x: badge.left + badge.width / 2,
      y: badge.top + badge.height / 2,
    };
    const composerPoint = {
      x: composer.left + composer.width / 2,
      y: composer.top + composer.height / 2,
    };

    try {
      await act(() => {
        moveBotSupervisionDrag(badgePoint, PAYLOAD);
      });
      expect(dropZone.getAttribute("data-over-key")).toBe("");
      expect(dropZone.hasAttribute("data-bot-supervision-over")).toBe(false);
      expect(dropBotSupervision(badgePoint, PAYLOAD)).toBe(false);

      await act(() => {
        moveBotSupervisionDrag(composerPoint, PAYLOAD);
      });
      expect(dropZone.getAttribute("data-over-key")).toBe("thread-b");
      expect(dropZone.getAttribute("data-bot-supervision-over")).toBe("true");

      let handled = false;
      await act(() => {
        handled = dropBotSupervision(composerPoint, PAYLOAD);
      });
      expect(handled).toBe(true);
      expect(drops.get("thread-b")).toEqual([PAYLOAD]);
      expect(drops.get("thread-a")).toEqual([]);
    } finally {
      await act(() => {
        endBotSupervisionDrag();
      });
    }
  });
});

const THREAD_ID = "thread-a" as ThreadId;
const BASE_LINEAGE = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: THREAD_ID,
} as const;

function supervisionThread(overrides: Record<string, unknown> = {}): BotSupervisionThread {
  return {
    id: THREAD_ID,
    archivedAt: null,
    lineage: BASE_LINEAGE,
    handoff: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  } as unknown as BotSupervisionThread;
}

function botSettings(overrides: Record<string, unknown> = {}) {
  return {
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    ...overrides,
  } as unknown as ServerSettings;
}

const GhostProbe = memo(function GhostProbe() {
  const ghost = useBotSupervisionDragGhost();
  return (
    <div
      data-testid="drag-ghost-probe"
      data-visible={ghost === null ? "false" : "true"}
      data-target-status={ghost?.targetStatus ?? ""}
    />
  );
});

describe("bot supervision eligibility", () => {
  it("rejects drafts and threads that can never be supervised", () => {
    expect(
      canAcceptBotSupervisionDrop({
        isServerThread: false,
        embedded: false,
        botPage: false,
        isActiveBot: false,
        thread: supervisionThread(),
      }),
    ).toBe(false);
    expect(isBotSupervisionThreadEligible(supervisionThread())).toBe(true);
    expect(isBotSupervisionThreadEligible(supervisionThread({ id: "bot:1" as ThreadId }))).toBe(
      false,
    );
    expect(
      isBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, relationshipToParent: "subagent" } }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, sideChat: true } }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, workflowStep: true } }),
      ),
    ).toBe(false);
    expect(isBotSupervisionThreadEligible(supervisionThread({ settledOverride: "settled" }))).toBe(
      false,
    );
    expect(
      isBotSupervisionThreadEligible(supervisionThread({ settledAt: "2026-01-01T00:00:00.000Z" })),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        supervisionThread({
          handoff: {
            state: "departed",
            handoffId: "handoff-1",
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
            threadId: THREAD_ID,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isBotSupervisionThreadEligible(
        supervisionThread({
          handoff: {
            state: "departing",
            handoffId: "handoff-1",
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
          },
        }),
      ),
    ).toBe(false);
  });

  it("requires the environment's Bot switch and excludes the Bot's own thread", () => {
    expect(isBotSupervisionEligible(supervisionThread(), botSettings())).toBe(true);
    expect(isBotSupervisionEligible(supervisionThread(), botSettings({ botEnabled: false }))).toBe(
      false,
    );
    expect(
      isBotSupervisionEligible(supervisionThread(), botSettings({ botThreadId: THREAD_ID })),
    ).toBe(false);
  });
});

describe("botSupervisionDrag target status", () => {
  it("reports can-supervise, already-supervised, environment-mismatch and read-only", async () => {
    const drops = new Map<string, Array<BotSupervisionDragPayload>>([["thread-a", []]]);
    await using screen = await render(
      <ConversationDropHarness targetKey="thread-a" drops={drops} />,
    );
    const zone = () => screen.getByTestId("conversation-drop-zone").element();
    const point = { x: 210, y: 220 };
    const rerender = async (meta?: Partial<BotSupervisionDropTargetMeta>) => {
      await screen.rerender(
        <ConversationDropHarness targetKey="thread-a" drops={drops} meta={meta} />,
      );
      await act(() => {
        moveBotSupervisionDrag(point, PAYLOAD);
      });
      return zone().getAttribute("data-target-status");
    };

    try {
      expect(await rerender()).toBe("can-supervise");
      expect(await rerender({ alreadySupervised: true })).toBe("already-supervised");
      expect(await rerender({ canManage: false })).toBe("read-only");
      expect(await rerender({ environmentId: "environment-remote" as EnvironmentId })).toBe(
        "environment-mismatch",
      );
    } finally {
      await act(() => {
        endBotSupervisionDrag();
      });
    }
  });
});

describe("createBotSupervisionUpdates", () => {
  it("serializes patches from the newest settings so quick drops do not overwrite each other", async () => {
    let current = botSettings();
    const patches: Array<{ readonly botWatchedThreadIds: ReadonlyArray<ThreadId> }> = [];
    const updates = createBotSupervisionUpdates({
      readSettings: () => current,
      update: async (_environmentId, patch) => {
        patches.push(patch);
        current = { ...current, ...patch };
        return AsyncResult.success(current);
      },
    });

    await Promise.all([
      updates.update(ENVIRONMENT_ID, "thread-1" as ThreadId, "resume"),
      updates.update(ENVIRONMENT_ID, "thread-2" as ThreadId, "resume"),
    ]);

    expect(patches).toHaveLength(2);
    expect(patches[1]!.botWatchedThreadIds).toEqual([
      "thread-1" as ThreadId,
      "thread-2" as ThreadId,
    ]);
    expect(current.botWatchedThreadIds).toEqual(["thread-1" as ThreadId, "thread-2" as ThreadId]);
  });

  it("re-reads live settings after the queue drains instead of reusing the stale reply", async () => {
    let current = botSettings();
    const patches: Array<{ readonly botWatchedThreadIds: ReadonlyArray<ThreadId> }> = [];
    const updates = createBotSupervisionUpdates({
      readSettings: () => current,
      update: async (_environmentId, patch) => {
        patches.push(patch);
        current = { ...current, ...patch };
        return AsyncResult.success(current);
      },
    });

    await updates.update(ENVIRONMENT_ID, "thread-1" as ThreadId, "resume");
    // Another surface (settings page, sidebar menu, another device) writes while the queue is idle.
    current = {
      ...current,
      botWatchedThreadIds: [...current.botWatchedThreadIds, "external-thread" as ThreadId],
    };

    await updates.update(ENVIRONMENT_ID, "thread-2" as ThreadId, "resume");

    expect(patches[1]!.botWatchedThreadIds).toEqual([
      "thread-1" as ThreadId,
      "external-thread" as ThreadId,
      "thread-2" as ThreadId,
    ]);
  });

  it("ignores a duplicate request for the same thread while one is in flight", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const updates = createBotSupervisionUpdates({
      readSettings: () => botSettings(),
      update: async () => {
        calls += 1;
        await gate;
        return AsyncResult.success(botSettings());
      },
    });

    const first = updates.update(ENVIRONMENT_ID, "thread-1" as ThreadId, "resume");
    const duplicate = await updates.update(ENVIRONMENT_ID, "thread-1" as ThreadId, "resume");
    expect(duplicate).toBeNull();
    release();
    await first;
    expect(calls).toBe(1);
  });
});

describe("startBotSupervisionPointerDrag", () => {
  it("waits for the drag threshold and cancels the ghost on Escape", async () => {
    await using screen = await render(<GhostProbe />);
    const source = document.createElement("div");
    source.setAttribute("data-bot-supervision-drag-source", "true");
    Object.assign(source.style, {
      position: "fixed",
      left: "10px",
      top: "10px",
      width: "60px",
      height: "30px",
    });
    let sensor: ReturnType<typeof startBotSupervisionPointerDrag> = undefined;
    source.addEventListener("pointerdown", (event) => {
      sensor = startBotSupervisionPointerDrag(event as PointerEvent, PAYLOAD);
    });
    document.body.append(source);
    const probe = () => screen.getByTestId("drag-ghost-probe").element();

    try {
      await act(() => {
        source.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            isPrimary: true,
            button: 0,
            buttons: 1,
            pointerId: 1,
            pointerType: "mouse",
            clientX: 20,
            clientY: 20,
          }),
        );
        document.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            buttons: 1,
            pointerId: 1,
            clientX: 23,
            clientY: 20,
          }),
        );
      });
      expect(probe().getAttribute("data-visible")).toBe("false");

      await act(() => {
        document.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            buttons: 1,
            pointerId: 1,
            clientX: 60,
            clientY: 20,
          }),
        );
      });
      expect(probe().getAttribute("data-visible")).toBe("true");

      await act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(probe().getAttribute("data-visible")).toBe("false");
    } finally {
      await act(() => {
        sensor?.cancel();
      });
      source.remove();
    }
  });
});
