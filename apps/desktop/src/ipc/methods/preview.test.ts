import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewCaptureFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Fiber from "effect/Fiber";
import * as NodeEvents from "node:events";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ZenCookieAutoSync from "../../preview/BrowserImport/ZenCookieAutoSync.ts";
import * as LoopbackTunnel from "../../preview/LoopbackTunnel.ts";
import * as RemoteBrowsing from "../../preview/RemoteBrowsing.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as PreviewIpc from "./preview.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";

const { fromPartition } = vi.hoisted(() => ({
  fromPartition: vi.fn<typeof Electron.session.fromPartition>(() => {
    throw new Error("Session can only be received when app is ready");
  }),
}));

vi.mock("electron", () => ({
  app: {
    getAppMetrics: () => [
      { type: "Utility", serviceName: "network.mojom.NetworkService", pid: 123 },
    ],
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  session: {
    fromPartition,
  },
  webContents: {
    fromId: vi.fn(() => null),
  },
}));

const decodeCaptureFailure = Schema.decodeUnknownEffect(PreviewCaptureFailure);

describe("preview IPC methods", () => {
  const invokeCapture = (
    method: typeof PreviewIpc.startRecording | typeof PreviewIpc.captureScreenshot,
    manager: Partial<PreviewManager.PreviewManager["Service"]>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
        const ipc = DesktopIpc.make(
          {
            removeHandler: vi.fn(),
            handle: (_channel, registered) => {
              listener = registered;
            },
            removeAllListeners: vi.fn(),
            on: vi.fn(),
          },
          () => Effect.succeed(true),
        );
        yield* ipc.handle(method);
        return yield* Effect.promise(async () =>
          structuredClone(await listener!({ sender: { id: 7 } }, { tabId: "capture-tab" })),
        );
      }).pipe(
        Effect.provideService(
          PreviewManager.PreviewManager,
          manager as PreviewManager.PreviewManager["Service"],
        ),
        Effect.provideService(DesktopClientSettings.DesktopClientSettings, {
          get: Effect.succeedNone,
          set: () => Effect.void,
        }),
      ),
    );

  effectIt.effect.each([
    {
      cause: new Error("Current display surface not available for capture"),
      reason: "capture-unavailable",
      guidance: ["target tab", "unlocked", "display is on", "window is restored"],
    },
  ])(
    "transports a safe $reason screenshot diagnostic through registered IPC",
    ({ cause, reason, guidance }) =>
      Effect.gen(function* () {
        const result = yield* invokeCapture(PreviewIpc.captureScreenshot, {
          captureScreenshot: (tabId) =>
            Effect.fail(
              new PreviewManager.PreviewOperationError({
                operation: "captureScreenshot.capturePage",
                tabId,
                artifactPath: "/private/capture.png",
                cause,
              }),
            ),
        });
        expect(result).toEqual({
          _tag: "PreviewCaptureFailure",
          reason,
          stage: "capture-page",
        });
        const failure = yield* decodeCaptureFailure(result);
        for (const phrase of guidance) expect(failure.message).toContain(phrase);
      }),
  );

  beforeEach(() => {
    fromPartition.mockClear();
  });

  effectIt.effect(
    "only publishes a routed partition to its owner and revokes it on renderer loss",
    () =>
      Effect.gen(function* () {
        const owner = Object.assign(new NodeEvents.EventEmitter(), {
          id: 3,
          isDestroyed: () => false,
        });
        const host = owner as unknown as Electron.WebContents;
        const pending = Promise.withResolvers<Electron.ProxyConfig>();
        const routed = Promise.withResolvers<void>();
        const cleared = Promise.withResolvers<void>();
        const session = Object.assign(new NodeEvents.EventEmitter(), {
          setPermissionCheckHandler: vi.fn(),
          setPermissionRequestHandler: vi.fn(),
          webRequest: {
            onBeforeRequest: vi.fn(),
            onHeadersReceived: vi.fn(),
            onBeforeRedirect: vi.fn(),
            onCompleted: vi.fn(),
            onErrorOccurred: vi.fn(),
          },
          setProxy: (config: Electron.ProxyConfig) => {
            pending.resolve(config);
            return routed.promise;
          },
          closeAllConnections: async () => {},
          clearStorageData: async () => cleared.resolve(),
          clearAuthCache: async () => {},
        });
        fromPartition.mockReturnValueOnce(session as unknown as Electron.Session);
        const input = { environmentId: "env", sessionId: "session" };
        const start = yield* RemoteBrowsing.prepare(host, input, () => false).pipe(
          Effect.forkChild,
        );
        const config = yield* Effect.promise(() => pending.promise);
        expect(config).toEqual({
          mode: "fixed_servers",
          proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:\d+$/),
          proxyBypassRules: "<-loopback>",
        });
        const partition = fromPartition.mock.calls[0]![0];
        expect(partition.startsWith("persist:")).toBe(false);
        expect(RemoteBrowsing.ownsPartition(host, partition)).toBe(false);
        routed.resolve();
        expect(yield* Fiber.join(start)).toEqual({ partition });
        yield* RemoteBrowsing.end(4, input.sessionId);
        expect(RemoteBrowsing.ownsPartition(host, partition)).toBe(true);
        const preventDefault = vi.fn();
        session.emit("will-download", { preventDefault });
        expect(preventDefault).toHaveBeenCalled();
        const guest = Object.assign(new NodeEvents.EventEmitter(), {
          session,
          hostWebContents: host,
          isDestroyed: () => false,
          close: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          setWebRTCIPHandlingPolicy: vi.fn(),
        });
        RemoteBrowsing.hardenGuest(guest as unknown as Electron.WebContents);
        expect(guest.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: "deny" });
        expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
        owner.emit("render-process-gone");
        yield* Effect.promise(() => cleared.promise);
        expect(guest.close).toHaveBeenCalled();
        expect(RemoteBrowsing.ownsPartition(host, partition)).toBe(false);
      }).pipe(
        Effect.provideService(LoopbackTunnel.LoopbackTunnel, {
          requestAccess: () => Effect.succeed("wss://remote.test/api/preview/tunnel"),
        } as unknown as LoopbackTunnel.LoopbackTunnel["Service"]),
      ),
  );

  it("keeps the legacy default partition scope and incognito persistence", () => {
    expect(PreviewIpc.resolvePartitionScope("environment::legacy", undefined)).toEqual({
      scope: "environment::legacy",
      persistent: true,
    });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", DEFAULT_BROWSER_PROFILE_ID),
    ).toEqual({ scope: "environment::legacy", persistent: true });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", INCOGNITO_BROWSER_PROFILE_ID),
    ).toEqual({
      scope: '["environment::legacy","incognito"]',
      persistent: false,
      namespace: "profile",
    });
  });

  effectIt.effect(
    "syncs opt-in Zen cookies for persistent profiles on getPreviewConfig and skips incognito",
    () => {
      const syncedCalls: Array<{
        readonly scope: string | undefined;
        readonly environmentId: string | undefined;
      }> = [];
      return Effect.scoped(
        Effect.gen(function* () {
          let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
          const ipc = DesktopIpc.make(
            {
              removeHandler: vi.fn(),
              handle: (_channel, registered) => {
                listener = registered;
              },
              removeAllListeners: vi.fn(),
              on: vi.fn(),
            },
            () => Effect.succeed(true),
          );
          yield* ipc.handle(PreviewIpc.getPreviewConfig);

          const callConfig = (environmentId: string, profileId?: string) =>
            Effect.promise(async () =>
              listener!(
                { sender: { id: 7 } },
                {
                  environmentId,
                  ...(profileId === undefined ? {} : { profileId }),
                },
              ),
            );

          yield* callConfig("env-local", undefined);
          yield* callConfig("env-local", "work");
          yield* callConfig("env-remote", undefined);
          yield* callConfig("env-local", INCOGNITO_BROWSER_PROFILE_ID);

          expect(syncedCalls).toEqual([
            { scope: "env-local", environmentId: "env-local" },
            { scope: JSON.stringify(["env-local", "work"]), environmentId: "env-local" },
            { scope: "env-remote", environmentId: "env-remote" },
          ]);
        }).pipe(
          Effect.provideService(PreviewManager.PreviewManager, {
            getBrowserSession: () => Effect.succeed({} as Electron.Session),
            getBrowserPartition: (scope?: string) => Effect.succeed(`persist:${scope ?? "shared"}`),
          } as unknown as PreviewManager.PreviewManager["Service"]),
          Effect.provideService(LoopbackTunnel.LoopbackTunnel, {
            route: () => Effect.void,
          } as unknown as LoopbackTunnel.LoopbackTunnel["Service"]),
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
            previewPickPreloadPath: "/tmp/t3/preview-pick-preload.cjs",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Effect.provideService(ZenCookieAutoSync.ZenCookieAutoSync, {
            configure: () => Effect.void,
            syncNow: () =>
              Effect.succeed({
                imported: 0,
                totalSynced: 0,
                skipped: 0,
                syncedAt: "2026-12-26T00:00:00.000Z",
              }),
            syncBeforeNavigate: (scope, environmentId) =>
              Effect.sync(() => {
                syncedCalls.push({ scope, environmentId });
              }),
            noteActivity: () => Effect.void,
            invalidateCookies: () => Effect.void,
            getStatus: Effect.succeed({
              enabled: true,
              syncing: false,
              lastSyncedAt: null,
              lastImported: 0,
              totalSynced: 0,
              lastError: null,
            }),
          }),
        ),
      );
    },
  );
});
