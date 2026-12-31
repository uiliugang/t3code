import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { selectThreadRightPanelState } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { useThreadPopoutStore } from "../threadPopoutStore";
import {
  canOpenLinkedThreadInPanel,
  canOpenThreadInPanel,
  openSideThread,
  resolveThreadOpenRoute,
} from "./sideChatPane";

const environmentId = EnvironmentId.make("environment:test");
const mainRef = scopeThreadRef(environmentId, ThreadId.make("main"));
const sideChatRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));

it("routes a side chat to its parent with the side chat tab active", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const route = resolveThreadOpenRoute(
    sideChatRef,
    { lineage: { sideChat: true, parentThreadId: mainRef.threadId } as never },
    false,
  );

  expect(route).toEqual(mainRef);
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, mainRef)?.id,
  ).toBe("thread:side-chat");
  expect(
    resolveThreadOpenRoute(
      mainRef,
      { lineage: { sideChat: false, parentThreadId: null } as never },
      false,
    ),
  ).toBe(mainRef);
});

it("opens a side thread beside the thread the click was in, or in its place", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const navigated: unknown[] = [];
  const open = (
    input: Pick<Parameters<typeof openSideThread>[0], "threadRef" | "panelRef" | "intent">,
  ) => openSideThread({ ...input, navigate: (ref) => void navigated.push(ref) });
  const surfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, mainRef).surfaces;

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "primary" })).toBe("panel");
  expect(surfaces().map((surface) => surface.id)).toEqual(["thread:side-chat"]);
  expect(navigated).toEqual([]);

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "alternate" })).toBe("main");
  expect(navigated).toEqual([sideChatRef]);

  // Cross-environment subagents open beside the active thread as cross-environment tabs.
  const elsewhere = scopeThreadRef(EnvironmentId.make("environment:other"), sideChatRef.threadId);
  expect(open({ threadRef: elsewhere, panelRef: mainRef, intent: "primary" })).toBe("panel");
  expect(surfaces()).toEqual([
    { id: "thread:side-chat", kind: "thread", threadId: sideChatRef.threadId },
    {
      id: "thread:environment%3Aother:side-chat",
      kind: "thread",
      threadId: elsewhere.threadId,
      environmentId: elsewhere.environmentId,
    },
  ]);
  expect(open({ threadRef: elsewhere, panelRef: mainRef, intent: "alternate" })).toBe("main");

  // No panel shows a thread beside itself, or where there is none.
  expect(open({ threadRef: mainRef, panelRef: mainRef, intent: "panel" })).toBe("main");
  expect(open({ threadRef: sideChatRef, panelRef: null, intent: "panel" })).toBe("main");
  expect(navigated).toEqual([sideChatRef, elsewhere, mainRef, sideChatRef]);
  expect(surfaces()).toHaveLength(2);

  // A disconnected saved cross-environment thread falls back to main view so reconnect UI can render.
  const offlineEnv = EnvironmentId.make("environment:offline");
  const offlineRef = scopeThreadRef(offlineEnv, sideChatRef.threadId);
  const originalGet = appAtomRegistry.get.bind(appAtomRegistry);
  using _spy = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
    if (atom === environmentPresentations.presentationsAtom) {
      return new Map([
        [environmentId, { connection: { phase: "connected" } }],
        [elsewhere.environmentId, { connection: { phase: "connected" } }],
        [offlineEnv, { connection: { phase: "disconnected" } }],
      ]) as never;
    }
    return originalGet(atom);
  });
  expect(canOpenThreadInPanel(elsewhere, mainRef)).toBe(true);
  expect(canOpenThreadInPanel(offlineRef, mainRef)).toBe(false);
  expect(open({ threadRef: offlineRef, panelRef: mainRef, intent: "primary" })).toBe("main");
  expect(navigated.at(-1)).toEqual(offlineRef);

  // A popped-out thread never opens connected or linked tabs in a side panel.
  useThreadPopoutStore.setState({
    popouts: [{ key: scopedThreadKey(mainRef) } as never],
  });
  try {
    expect(canOpenThreadInPanel(elsewhere, mainRef)).toBe(false);
    expect(canOpenLinkedThreadInPanel(offlineRef, mainRef)).toBe(false);
  } finally {
    useThreadPopoutStore.setState({ popouts: [] });
  }
});
