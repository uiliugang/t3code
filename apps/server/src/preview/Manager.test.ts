import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { type PreviewEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";

const DRAIN_LIMIT = 100;

interface EventCollector {
  readonly drain: Effect.Effect<ReadonlyArray<PreviewEvent>>;
}

/** The shared live layer retains state between tests; counts need unique thread ids. */
let nextThreadId = 0;
const freshThreadId = () => ThreadId.make(`thread-${++nextThreadId}`);

/** Subscribe synchronously before publishing so the forked consumer cannot miss events. */
const collectEvents = Effect.gen(function* () {
  const manager = yield* PreviewManager.PreviewManager;
  const subscription = yield* manager.subscribeEvents;
  const collector: EventCollector = {
    drain: PubSub.takeUpTo(subscription, DRAIN_LIMIT),
  };
  return collector;
}).pipe(Effect.withSpan("preview.test.collectEvents"));

const layer = PreviewManager.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-manager-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

it.layer(layer)("PreviewManager", (it) => {
  it.effect("opens a session and emits opened with normalized URL", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const snapshot = yield* manager.open({ threadId, url: "localhost:5173" });
      expect(snapshot.tabId.startsWith("tab_")).toBe(true);
      expect(snapshot.navStatus._tag).toBe("Loading");
      if (snapshot.navStatus._tag === "Loading") {
        expect(snapshot.navStatus.url).toBe("http://localhost:5173/");
      }

      const events = yield* collector.drain;
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("opened");
      if (events[0]?.type === "opened") {
        expect(events[0].tabId).toBe(snapshot.tabId);
      }
    }),
  );

  it.effect("reissues presentation requests without replaying them on navigation", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const opened = yield* manager.open({ threadId, runtime: "server", reveal: false });
      yield* manager.requestReveal({
        threadId,
        tabId: opened.tabId,
        force: true,
        surface: "panel",
      });
      const first = (yield* manager.list({ threadId })).sessions[0];
      expect(first?.reveal).toBe(true);
      expect(first?.revealRequest).toMatchObject({ force: true, surface: "panel" });
      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        serverControlled: true,
        navStatus: { _tag: "Success", url: "http://localhost:5173/", title: "Dev" },
        canGoBack: false,
        canGoForward: false,
      });
      expect((yield* manager.list({ threadId })).sessions[0]?.revealRequest).toEqual(
        first?.revealRequest,
      );
      yield* manager.requestReveal({ threadId, tabId: opened.tabId, force: false });
      const second = (yield* manager.list({ threadId })).sessions[0];
      expect(second?.revealRequest?.id).not.toBe(first?.revealRequest?.id);
      expect(second?.revealRequest).toMatchObject({ force: false, surface: "auto" });
      const events = yield* collector.drain;
      const last = events.at(-1);
      expect(last?.type).toBe("navigated");
      if (last?.type === "navigated")
        expect(last.snapshot.revealRequest).toEqual(second?.revealRequest);
    }),
  );

  it.effect("orders list snapshots and events with one monotonic revision", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const before = yield* manager.list({ threadId });

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url: "http://localhost:5173/ready", title: "Ready" },
        canGoBack: true,
        canGoForward: false,
      });

      const events = yield* collector.drain;
      const listed = yield* manager.list({ threadId });
      expect(events).toHaveLength(2);
      expect(events[0]!.serverEpoch).toBe(listed.serverEpoch);
      expect(events[1]!.serverEpoch).toBe(listed.serverEpoch);
      expect(events[0]!.revision).toBeGreaterThan(before.revision);
      expect(events[1]!.revision).toBeGreaterThan(events[0]!.revision);
      expect(listed.revision).toBe(events[1]!.revision);
      expect(listed.sessions).toHaveLength(1);
    }),
  );

  it.effect("resizes a tab and preserves its viewport across navigation reports", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });

      const resized = yield* manager.resize({
        threadId,
        tabId: opened.tabId,
        viewport: { _tag: "freeform", width: 1024, height: 768 },
      });
      expect(resized.viewport).toEqual({ _tag: "freeform", width: 1024, height: 768 });

      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url: "http://localhost:5173/resized", title: "Resized" },
        canGoBack: true,
        canGoForward: false,
      });
      const listed = yield* manager.list({ threadId });
      expect(listed.sessions[0]?.viewport).toEqual(resized.viewport);

      const events = yield* collector.drain;
      expect(events.map((event) => event.type)).toEqual(["opened", "resized", "navigated"]);
    }),
  );

  it.effect(
    "rejects client status reports for server tabs without changing state or emitting events",
    () =>
      Effect.gen(function* () {
        const threadId = freshThreadId();
        const manager = yield* PreviewManager.PreviewManager;
        const opened = yield* manager.open({ threadId, runtime: "server", reveal: false });
        const collector = yield* collectEvents;
        const before = yield* manager.list({ threadId });
        const input = {
          threadId,
          tabId: opened.tabId,
          navStatus: {
            _tag: "Success" as const,
            url: "http://localhost:5173/changed",
            title: "Changed",
          },
          canGoBack: true,
          canGoForward: true,
        };
        const rejected = yield* manager.reportStatus(input).pipe(Effect.flip);
        expect(rejected._tag).toBe("PreviewControlRequiredError");
        expect(yield* manager.list({ threadId })).toEqual(before);
        expect(yield* collector.drain).toEqual([]);

        yield* manager.reportStatus({ ...input, serverControlled: true });
        expect((yield* manager.list({ threadId })).sessions[0]).toMatchObject({
          navStatus: input.navStatus,
          canGoBack: true,
          canGoForward: true,
        });
        const events = yield* collector.drain;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: "navigated",
          snapshot: { navStatus: input.navStatus },
        });
      }),
  );

  it.effect(
    "ignores status reports for closed or unknown tabs without changing state or emitting events",
    () =>
      Effect.gen(function* () {
        const threadId = freshThreadId();
        const manager = yield* PreviewManager.PreviewManager;
        const collector = yield* collectEvents;
        const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
        yield* manager.close({ threadId, tabId: opened.tabId });
        yield* collector.drain;

        const before = yield* manager.list({ threadId });
        const report = {
          navStatus: {
            _tag: "Success" as const,
            url: "http://localhost:5173/late",
            title: "Late",
          },
          canGoBack: false,
          canGoForward: false,
        };
        yield* manager.reportStatus({ ...report, threadId, tabId: opened.tabId });
        yield* manager.reportStatus({ ...report, threadId, tabId: "tab_missing" });

        expect(yield* manager.list({ threadId })).toEqual(before);
        expect(yield* collector.drain).toEqual([]);
      }),
  );

  it.effect("failed events carry the current Back/Forward availability", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const collector = yield* collectEvents;

      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: {
          _tag: "LoadFailed",
          url: "http://localhost:5173/",
          title: "",
          code: -2,
          description: "Page crashed",
        },
        canGoBack: false,
        canGoForward: true,
      });

      const events = yield* collector.drain;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "failed", canGoBack: false, canGoForward: true });
    }),
  );

  it.effect("close with explicit tabId removes only that tab", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const a = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const b = yield* manager.open({ threadId, url: "http://localhost:3000" });

      yield* manager.close({ threadId, tabId: a.tabId });

      const list = yield* manager.list({ threadId });
      expect(list.sessions.map((s) => s.tabId)).toEqual([b.tabId]);
    }),
  );

  it.effect(
    "populates revealRequest and event-level revealRequestId only on open(reveal: true) and requestReveal",
    () =>
      Effect.gen(function* () {
        const threadId = freshThreadId();
        const manager = yield* PreviewManager.PreviewManager;
        const collector = yield* collectEvents;

        const desktopTab = yield* manager.open({
          threadId,
          url: "http://localhost:5173",
          runtime: "server",
          reveal: true,
          revealSurface: "panel",
        });
        expect(desktopTab.revealRequest).toMatchObject({ force: true, surface: "panel" });
        yield* manager.markDesktopHosted({ threadId, tabId: desktopTab.tabId });
        yield* manager.reportStatus({
          threadId,
          tabId: desktopTab.tabId,
          navStatus: { _tag: "Success", url: "http://localhost:5173", title: "Home" },
          canGoBack: false,
          canGoForward: false,
          serverControlled: true,
        });
        yield* manager.announce({ threadId, tabId: desktopTab.tabId });
        yield* manager.requestReveal({
          threadId,
          tabId: desktopTab.tabId,
          force: true,
          surface: "float",
        });

        const forcedHeadless = yield* manager.open({
          threadId,
          runtime: "server",
          headless: true,
          reveal: false,
        });
        expect(forcedHeadless.revealRequest).toBeUndefined();
        expect(forcedHeadless).toMatchObject({ headless: true, backendKind: "headless" });

        const events = yield* collector.drain;
        const openedDesktop = events.find(
          (event) => event.type === "opened" && event.tabId === desktopTab.tabId,
        );
        expect(openedDesktop?.type === "opened" ? openedDesktop.revealRequestId : undefined).toBe(
          desktopTab.revealRequest?.id,
        );
        const navigatedEvents = events.filter(
          (event) => event.type === "navigated" && event.tabId === desktopTab.tabId,
        );
        expect(navigatedEvents).toHaveLength(2);
        expect(
          navigatedEvents[0]?.type === "navigated"
            ? navigatedEvents[0].revealRequestId
            : "unexpected",
        ).toBeUndefined();
        expect(
          navigatedEvents[1]?.type === "navigated" ? navigatedEvents[1].revealRequestId : undefined,
        ).toBeTruthy();

        const listed = yield* manager.list({ threadId });
        const byId = new Map(listed.sessions.map((s) => [s.tabId, s]));
        expect(byId.get(desktopTab.tabId)?.backendKind).toBe("desktop");
        expect(byId.get(forcedHeadless.tabId)).toMatchObject({
          headless: true,
          backendKind: "headless",
        });
      }),
  );

  it.effect("rejects uncontrolled resize and adjust for server tabs", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const opened = yield* manager.open({ threadId, runtime: "server", reveal: false });

      const rejectedResize = yield* manager
        .resize({
          threadId,
          tabId: opened.tabId,
          viewport: { _tag: "freeform", width: 800, height: 600 },
        })
        .pipe(Effect.flip);
      expect(rejectedResize._tag).toBe("PreviewControlRequiredError");

      const rejectedAdjust = yield* manager
        .adjust({ threadId, tabId: opened.tabId, clear: "cookies" })
        .pipe(Effect.flip);
      expect(rejectedAdjust._tag).toBe("PreviewControlRequiredError");

      const adjusted = yield* manager.adjust({
        threadId,
        tabId: opened.tabId,
        zoomFactor: 1.25,
        serverControlled: true,
      });
      expect(adjusted.zoomFactor).toBe(1.25);
    }),
  );
});
