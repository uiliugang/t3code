import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewCaptureFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ZenCookieAutoSync from "../../preview/BrowserImport/ZenCookieAutoSync.ts";
import * as LoopbackTunnel from "../../preview/LoopbackTunnel.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as PreviewIpc from "./preview.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";

const { fromPartition } = vi.hoisted(() => ({
  fromPartition: vi.fn(() => {
    throw new Error("Session can only be received when app is ready");
  }),
}));

vi.mock("electron", () => ({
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
      const syncedScopes: Array<string | undefined> = [];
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

          const callConfig = (profileId?: string) =>
            Effect.promise(async () =>
              listener!(
                { sender: { id: 7 } },
                {
                  environmentId: "env-local",
                  ...(profileId === undefined ? {} : { profileId }),
                },
              ),
            );

          yield* callConfig(undefined);
          yield* callConfig("work");
          yield* callConfig(INCOGNITO_BROWSER_PROFILE_ID);

          expect(syncedScopes).toEqual(["env-local", JSON.stringify(["env-local", "work"])]);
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
            syncBeforeNavigate: (scope) =>
              Effect.sync(() => {
                syncedScopes.push(scope);
              }),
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
