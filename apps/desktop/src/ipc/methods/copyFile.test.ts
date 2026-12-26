import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

const { clipboardHas, emitFocus, focusListeners, getFocusedWindow } = vi.hoisted(() => {
  const focusListeners = new Set<() => void>();
  return {
    focusListeners,
    emitFocus: () => {
      for (const listener of focusListeners) {
        focusListeners.delete(listener);
        listener();
      }
    },
    clipboardHas: vi.fn(async () => false),
    getFocusedWindow: vi.fn((): object | null => null),
  };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Electron main-process modules are unavailable in Node unit tests; mocks only the Electron boundary.
vi.mock("electron", () => ({
  app: {
    once: (event: string, listener: () => void) => {
      if (event === "browser-window-focus") focusListeners.add(listener);
    },
    removeListener: (event: string, listener: () => void) => {
      if (event === "browser-window-focus") focusListeners.delete(listener);
    },
  },
  BrowserWindow: { getFocusedWindow },
  clipboard: { has: clipboardHas },
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { removeStaleCopies } from "./copyFile.ts";

const makeSpanRecorder = () => {
  const started: Array<string> = [];
  const ended: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      started.push(options.name);
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push(options.name);
      };
      return span;
    },
  });
  return { started, ended, tracer };
};

it.effect("removeStaleCopies runs without waiting for focus off Wayland", () =>
  Effect.gen(function* () {
    focusListeners.clear();
    clipboardHas.mockClear();
    clipboardHas.mockResolvedValue(false);
    getFocusedWindow.mockReturnValue(null);

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const staleDir = path.join(stateDir, "copied-files", "copy-stale");
    yield* fs.makeDirectory(staleDir, { recursive: true });
    yield* fs.writeFileString(path.join(staleDir, "report.txt"), "stale");

    const spans = makeSpanRecorder();
    yield* removeStaleCopies.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        path,
        stateDir,
        platform: "darwin",
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.withTracer(spans.tracer),
    );

    assert.strictEqual(focusListeners.size, 0);
    assert.deepEqual(clipboardHas.mock.calls, [["text/uri-list"]]);
    assert.isFalse(yield* fs.exists(staleDir));
    assert.include(spans.ended, "desktop.copyFile.removeStaleCopies");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("removeStaleCopies waits for focus on Wayland before starting its span", () =>
  Effect.gen(function* () {
    focusListeners.clear();
    clipboardHas.mockClear();
    clipboardHas.mockResolvedValue(false);
    getFocusedWindow.mockReturnValue(null);

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const staleDir = path.join(stateDir, "copied-files", "copy-wayland");
    yield* fs.makeDirectory(staleDir, { recursive: true });
    yield* fs.writeFileString(path.join(staleDir, "report.txt"), "stale");

    const spans = makeSpanRecorder();
    const fiber = yield* removeStaleCopies.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        path,
        stateDir,
        platform: "linux",
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provideService(HostProcess.Environment, { XDG_SESSION_TYPE: "wayland" }),
      Effect.withTracer(spans.tracer),
      Effect.forkScoped({ startImmediately: true }),
    );

    assert.strictEqual(focusListeners.size, 1);
    assert.strictEqual(clipboardHas.mock.calls.length, 0);
    assert.notInclude(spans.started, "desktop.copyFile.removeStaleCopies");
    assert.isTrue(yield* fs.exists(staleDir));

    emitFocus();
    yield* Fiber.join(fiber);

    assert.deepEqual(clipboardHas.mock.calls, [["text/uri-list"]]);
    assert.isFalse(yield* fs.exists(staleDir));
    assert.include(spans.ended, "desktop.copyFile.removeStaleCopies");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
