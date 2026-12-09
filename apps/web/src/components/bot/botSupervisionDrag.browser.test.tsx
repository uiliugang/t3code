import type { EnvironmentId } from "@t3tools/contracts";
import { memo, useRef } from "react";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  botSupervisionDragSourceProps,
  botSupervisionDropTargetProps,
  dropBotSupervision,
  endBotSupervisionDrag,
  moveBotSupervisionDrag,
  useBotSupervisionDragGhost,
  useBotSupervisionDrop,
  type BotSupervisionDragPayload,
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
}: {
  targetKey: string;
  drops: Map<string, Array<BotSupervisionDragPayload>>;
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
      style={{ position: "fixed", inset: 0, width: 400, height: 300 }}
      {...botSupervisionDropTargetProps(targetKey)}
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
