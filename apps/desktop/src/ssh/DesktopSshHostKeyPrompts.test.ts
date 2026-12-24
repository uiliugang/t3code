import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  SSH_HOST_KEY_PROMPT_CHANNEL,
  SSH_HOST_KEY_PROMPT_SETTLED_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopSshHostKeyPrompts from "./DesktopSshHostKeyPrompts.ts";

const FIXTURE_KEY_A = "AAAAC3NzaC1lZDI1NTE5AAAAIPebKbsw5fs/bJ9tRiTo610d2tqUAlT2i9YEL8oBR0ph";
const FIXTURE_KEY_B = "AAAAC3NzaC1lZDI1NTE5AAAAIErWPeyg+cnM6iIHGuoaxq/XttJ6oj3McwntfbfyNLlq";

interface SentMessage {
  readonly channel: string;
  readonly args: readonly unknown[];
}

function makeTestWindow(
  options: {
    readonly isDestroyedError?: unknown;
    readonly sendError?: unknown;
  } = {},
) {
  const listeners = new Map<string, Set<() => void>>();
  const sentMessages: SentMessage[] = [];
  const waiters = new Map<string, Array<(message: SentMessage) => void>>();
  let destroyed = false;
  let minimized = true;
  let restored = false;
  let focused = false;
  let resolveRestored!: () => void;
  let resolveFocused!: () => void;
  const restoredPromise = new Promise<void>((resolve) => {
    resolveRestored = resolve;
  });
  const focusedPromise = new Promise<void>((resolve) => {
    resolveFocused = resolve;
  });

  const window = {
    isDestroyed: () => {
      if (options.isDestroyedError !== undefined) throw options.isDestroyedError;
      return destroyed;
    },
    isMinimized: () => minimized,
    restore: () => {
      restored = true;
      minimized = false;
      resolveRestored();
    },
    focus: () => {
      focused = true;
      resolveFocused();
    },
    once: (eventName: string, listener: () => void) => {
      const eventListeners = listeners.get(eventName) ?? new Set<() => void>();
      eventListeners.add(listener);
      listeners.set(eventName, eventListeners);
    },
    removeListener: (eventName: string, listener: () => void) => {
      listeners.get(eventName)?.delete(listener);
    },
    webContents: {
      send: (channel: string, ...args: readonly unknown[]) => {
        const message = { channel, args };
        sentMessages.push(message);
        if (options.sendError !== undefined) throw options.sendError;
        const channelWaiters = waiters.get(channel);
        if (channelWaiters !== undefined) {
          waiters.delete(channel);
          for (const resolve of channelWaiters) resolve(message);
        }
      },
    },
  };

  return {
    window,
    sentMessages,
    waitForMessage: (channel: string): Effect.Effect<SentMessage> => {
      const existing = sentMessages.find((message) => message.channel === channel);
      if (existing !== undefined) return Effect.succeed(existing);
      return Effect.promise(
        () =>
          new Promise<SentMessage>((resolve) => {
            const channelWaiters = waiters.get(channel) ?? [];
            channelWaiters.push(resolve);
            waiters.set(channel, channelWaiters);
          }),
      );
    },
    isRestored: () => restored,
    isFocused: () => focused,
    waitForRestore: () => Effect.promise(() => restoredPromise),
    waitForFocus: () => Effect.promise(() => focusedPromise),
    close: () => {
      destroyed = true;
      const closedListeners = [...(listeners.get("closed") ?? [])];
      listeners.delete("closed");
      for (const listener of closedListeners) listener();
    },
    destroy: () => {
      destroyed = true;
    },
  };
}

function layerElectronWindow(window: ReturnType<typeof makeTestWindow>["window"]) {
  return Layer.succeed(
    ElectronWindow.ElectronWindow,
    ElectronWindow.ElectronWindow.of({
      create: () => Effect.die("unexpected BrowserWindow creation"),
      main: Effect.succeedSome(window as Electron.BrowserWindow),
      currentMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      focusedMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      setMain: () => Effect.void,
      clearMain: () => Effect.void,
      reveal: () => Effect.void,
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: () => Effect.void,
    }),
  );
}

function layer(
  window: ReturnType<typeof makeTestWindow>["window"],
  options: { readonly homeDir: string; readonly timeoutMs?: number },
) {
  return DesktopSshHostKeyPrompts.layer({
    homeDir: options.homeDir,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  }).pipe(
    Layer.provide(layerElectronWindow(window)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(TestClock.layer()),
  );
}

function readPathEnv(): string | undefined {
  return process.env.PATH;
}

function writePathEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.PATH;
  else process.env.PATH = value;
}

const makeFakeKeyscan = Effect.fn("test.makeFakeKeyscan")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  keyscanLine: string,
) {
  const binDir = path.join(homeDir, "fake-bin");
  yield* fs.makeDirectory(binDir, { recursive: true });
  const script = path.join(binDir, "ssh-keyscan");
  yield* fs.writeFileString(script, `#!/bin/sh\nprintf '%s\\n' '${keyscanLine}'\n`);
  yield* fs.chmod(script, 0o755);
  return binDir;
});

describe("DesktopSshHostKeyPrompts", () => {
  it.effect("prompts for a changed host key and trusts it after acceptance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const existingLine = `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      yield* fs.writeFileString(knownHostsPath, `${existingLine}\n`);
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const fiber = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.forkScoped);
          const sent = yield* testWindow.waitForMessage(SSH_HOST_KEY_PROMPT_CHANNEL);
          const request = sent.args[0] as { readonly requestId: string };
          assert.equal(request.requestId.length > 0, true);
          yield* testWindow.waitForRestore();
          yield* testWindow.waitForFocus();
          assert.equal(testWindow.isRestored(), true);
          assert.equal(testWindow.isFocused(), true);

          yield* prompts.resolve({ requestId: request.requestId, accept: true });
          assert.equal(yield* Fiber.join(fiber), true);
          const raw = yield* fs.readFileString(knownHostsPath);
          assert.include(raw, FIXTURE_KEY_B);
          assert.notInclude(raw, FIXTURE_KEY_A);
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns false and keeps known_hosts when the user cancels", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      const knownHostsPath = path.join(sshDir, "known_hosts");
      const existingLine = `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test`;
      yield* fs.writeFileString(knownHostsPath, `${existingLine}\n`);
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const fiber = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.forkScoped);
          const sent = yield* testWindow.waitForMessage(SSH_HOST_KEY_PROMPT_CHANNEL);
          const request = sent.args[0] as { readonly requestId: string };
          yield* prompts.resolve({ requestId: request.requestId, accept: false });
          assert.equal(yield* Fiber.join(fiber), false);
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
        assert.equal(yield* fs.readFileString(knownHostsPath), `${existingLine}\n`);
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns false when the window closes while the prompt is open", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const fiber = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.forkScoped);
          yield* testWindow.waitForMessage(SSH_HOST_KEY_PROMPT_CHANNEL);
          testWindow.close();
          assert.equal(yield* Fiber.join(fiber), false);
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("times out unanswered prompts and sends the settled notification", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const fiber = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.forkScoped);
          yield* testWindow.waitForMessage(SSH_HOST_KEY_PROMPT_CHANNEL);
          yield* TestClock.adjust("2 seconds");
          assert.equal(yield* Fiber.join(fiber), false);
          assert.lengthOf(
            testWindow.sentMessages.filter(
              (message) => message.channel === SSH_HOST_KEY_PROMPT_SETTLED_CHANNEL,
            ),
            1,
          );
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir, timeoutMs: 1_000 })));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cleans up when the prompt fiber is interrupted and ignores repeated resolves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const fiber = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.forkScoped);
          const sent = yield* testWindow.waitForMessage(SSH_HOST_KEY_PROMPT_CHANNEL);
          const request = sent.args[0] as { readonly requestId: string };
          yield* Fiber.interrupt(fiber);
          yield* prompts.resolve({ requestId: request.requestId, accept: true });
          yield* prompts.resolve({ requestId: request.requestId, accept: true });
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("maps window failures to errors instead of Effect defects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_A} alice@example.test\n`,
      );
      const binDir = yield* makeFakeKeyscan(
        fs,
        path,
        homeDir,
        `[192.0.2.10]:8089 ssh-ed25519 ${FIXTURE_KEY_B} alice@example.test`,
      );
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow({ isDestroyedError: new Error("window gone") });
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const failure = yield* prompts
            .confirm({ alias: "192.0.2.10", hostname: "192.0.2.10", username: "root", port: 8089 })
            .pipe(Effect.flip);
          assert.equal(failure._tag, "SshPasswordPromptError");
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an explicit proxy message without prompting or scanning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped();
      const binDir = path.join(homeDir, "proxy-bin");
      yield* fs.makeDirectory(binDir, { recursive: true });
      const fakeSsh = path.join(binDir, "ssh");
      yield* fs.writeFileString(
        fakeSsh,
        `#!/bin/sh\ncase "$*" in *-G*) printf 'hostname 192.0.2.10\\nport 22\\nuser root\\nproxyjump bastion\\nproxycommand none\\n';; *) exit 1;; esac\n`,
      );
      yield* fs.chmod(fakeSsh, 0o755);
      const keyscanMarker = path.join(homeDir, "keyscan-called");
      const fakeKeyscan = path.join(binDir, "ssh-keyscan");
      yield* fs.writeFileString(fakeKeyscan, `#!/bin/sh\ntouch '${keyscanMarker}'\nexit 1\n`);
      yield* fs.chmod(fakeKeyscan, 0o755);
      const originalPath = readPathEnv();
      writePathEnv(`${binDir}:${originalPath ?? ""}`);
      try {
        const testWindow = makeTestWindow();
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshHostKeyPrompts.DesktopSshHostKeyPrompts;
          const failure = yield* prompts
            .confirm({ alias: "jumpbox", hostname: "192.0.2.10", username: "root", port: 22 })
            .pipe(Effect.flip);
          assert.equal(failure._tag, "SshPasswordPromptError");
          assert.include(failure.message, "proxy");
          assert.lengthOf(testWindow.sentMessages, 0);
        }).pipe(Effect.provide(layer(testWindow.window, { homeDir })));
        assert.isFalse(yield* fs.exists(keyscanMarker));
      } finally {
        writePathEnv(originalPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
