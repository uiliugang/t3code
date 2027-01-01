import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  type ConnectionCatalogEntry,
  type NetworkStatus,
  EnvironmentRegistry,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom } from "effect/reactivity";
import { reloadAppAsync } from "expo";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { MobileSecureStorage } from "../../persistence/mobile-secure-storage";
import * as AtomicFile from "../../lib/atomic-file";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
  startMobileAccount,
  startMobileAccountOnce,
  switchMobileRelay,
} from "./cloudAccountService";
import * as MobileRelay from "./mobileRelay";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { threadOutboxManager } from "../../state/thread-outbox";
import {
  composerCloudDraftsAtom,
  composerDraftsAtom,
  getComposerCloudAccountId,
  resetComposerDraftsLoadState,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo", () => ({ reloadAppAsync: vi.fn() }));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: async () => Exit.void,
  },
}));

vi.mock("expo-file-system", () => {
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  return {
    Paths: { document: "file:///documents" },
    Directory: class {
      create() {}
    },
    File: class {
      exists = true;
      create() {}
      moveSync() {}
      async text() {
        return document;
      }
      async write(contents: string) {
        document = contents;
      }
    },
  };
});
vi.mock("../../state/thread-outbox-storage", () => ({
  expoThreadOutboxStorage: {
    load: async () => ({ messages: [], errors: [] }),
    write: async () => {},
  },
  flushThreadOutboxWrites: async () => {},
}));

const a = {
  relayUrl: "https://a.example.test",
  accountId: "personal",
  refreshToken: "pr_" + "a".repeat(64),
  fcmProjectId: null,
};
const b = { ...a, relayUrl: "https://b.example.test" };
const c = { ...a, relayUrl: "https://c.example.test" };
const ownerC = JSON.stringify([c.relayUrl, c.accountId]);
const environmentC = EnvironmentId.make("c");
const ownerA = JSON.stringify([a.relayUrl, a.accountId]);
const ownerB = JSON.stringify([b.relayUrl, b.accountId]);
const environmentB = EnvironmentId.make("b");
const direct = EnvironmentId.make("b:direct");

vi.mock("../../connection/runtime", () => ({
  connectionAtomRuntime: Atom.runtime(
    Layer.unwrap(
      Effect.gen(function* () {
        const entries = new Map<EnvironmentId, ConnectionCatalogEntry>();
        for (const target of [
          new RelayConnectionTarget({ environmentId: environmentC, label: "C" }),
          new PrimaryConnectionTarget({
            environmentId: direct,
            label: "Direct",
            httpBaseUrl: "https://direct.test",
            wsBaseUrl: "wss://direct.test/ws",
          }),
        ]) {
          entries.set(target.environmentId, { target, profile: Option.none(), enabled: true });
        }
        return Layer.mergeAll(
          Layer.mock(ManagedRelay.ManagedRelayClient)({
            relayUrl: a.relayUrl,
            environmentSource: () => undefined,
          }),
          Layer.mock(MobileSecureStorage)({
            getItem: (key) =>
              Effect.succeed(
                key === MobileRelay.relaySourceKey(a.relayUrl, a.accountId, environmentB)
                  ? ownerB
                  : null,
              ),
            removeItem: () => Effect.void,
          }),
          Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
            entries:
              yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
                entries,
              ),
            networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
            unlisted: Effect.succeed([EnvironmentId.make("a"), environmentB]),
            removeRelayEnvironments: () =>
              Effect.sync(() => {
                appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
              }),
          }),
          Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({
            get: (environmentId) =>
              environmentId === environmentC
                ? Effect.succeedSome(
                    new TokenStore.RemoteDpopAccessToken({
                      accountId: a.accountId,
                      relaySource: ownerC,
                      environmentId,
                      label: "C",
                      endpoint: {
                        httpBaseUrl: c.relayUrl,
                        wsBaseUrl: "wss://c.example.test",
                        providerKind: "manual",
                      },
                      accessToken: "test",
                      expiresAtEpochMs: 1,
                      dpopThumbprint: "key",
                    }),
                  )
                : Effect.succeedNone,
          }),
        );
      }),
    ),
  ),
}));

vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    startMobileAccountOnce(clerk);
    using _detach = { [Symbol.dispose]: () => cloudAccountService.attach(clerk)() };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    startMobileAccountOnce(clerk);
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBe(session);
    expect(await getComposerCloudAccountId()).toBe("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it("preserves the promoted and remaining relays through removal and a failed reload", async () => {
    using _primary = vi.spyOn(MobileRelay, "personalRelaySession").mockReturnValue(a);
    using _sessions = vi.spyOn(MobileRelay, "personalRelaySessions").mockReturnValue([a, b, c]);
    await restoreCloudComposerDrafts(ownerA);
    const draft = { text: "unsent", attachments: [] };
    appAtomRegistry.set(composerDraftsAtom, {
      "a:thread": draft,
      "c:thread": draft,
      "b:thread": draft,
      "b:direct:thread": draft,
      "pending-task:queued": draft,
    });
    const queued = {
      environmentId: environmentB,
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("queued"),
      commandId: CommandId.make("command"),
      text: "queued for B",
      attachments: [],
      createdAt: "2026-08-31T12:00:00.000Z",
    };
    const queuedA = {
      ...queued,
      environmentId: EnvironmentId.make("a"),
      messageId: MessageId.make("queued-a"),
      commandId: CommandId.make("command-a"),
      text: "queued for A",
    };
    const queuedC = {
      ...queued,
      environmentId: environmentC,
      messageId: MessageId.make("queued-c"),
      commandId: CommandId.make("command-c"),
      text: "queued for C",
    };
    await threadOutboxManager.enqueue(queuedC);
    await threadOutboxManager.enqueue(queuedA);
    await threadOutboxManager.enqueue(queued);
    const outbox = () =>
      Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).flat();

    using revoke = vi.spyOn(MobileRelay, "signOutPersonalRelay").mockResolvedValue();
    using save = vi.spyOn(MobileRelay, "saveNextMobileRelay").mockResolvedValue();
    vi.mocked(reloadAppAsync).mockRejectedValue(new Error("Cannot reload"));
    using _fail = vi
      .spyOn(AtomicFile, "writeFileAtomically")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(switchMobileRelay(null, { action: "remove", session: a })).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    expect(await getComposerCloudAccountId()).toBe(ownerA);
    expect(outbox()).toEqual(expect.arrayContaining([queuedA, queued]));

    await expect(switchMobileRelay(null, { action: "remove", session: a })).rejects.toThrow(
      "Cannot reload",
    );
    await expect(switchMobileRelay(null, { action: "select", session: c })).rejects.toThrow(
      "Cannot reload",
    );
    expect(reloadAppAsync).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledExactlyOnceWith({ primary: b.relayUrl, sessions: [b, c] });
    expect(revoke).toHaveBeenCalledExactlyOnceWith(a);
    expect(appAtomRegistry.get(composerDraftsAtom)).toEqual({ "b:direct:thread": draft });
    expect(outbox()).toEqual([]);

    appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    expect(await getComposerCloudAccountId()).toBe(ownerA);
    expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut[ownerC]).toMatchObject({
      drafts: { "c:thread": draft },
      queuedMessages: [queuedC],
    });
    _primary.mockReturnValue(b);
    _sessions.mockReturnValue([b, c]);
    await startMobileAccount(null);
    expect(await getComposerCloudAccountId()).toBe(ownerB);
    expect(appAtomRegistry.get(composerDraftsAtom)).toEqual({
      "c:thread": draft,
      "b:thread": draft,
      "b:direct:thread": draft,
      "pending-task:queued": draft,
    });
    expect(outbox()).toHaveLength(2);
    expect(outbox()).toEqual(expect.arrayContaining([queuedC, queued]));
    expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut[ownerA]).toMatchObject({
      drafts: { "a:thread": draft },
      queuedMessages: [queuedA],
    });
    _sessions.mockReturnValue([b, c, a]);
    await startMobileAccount(null);
    expect(await getComposerCloudAccountId()).toBe(ownerB);
    expect(appAtomRegistry.get(composerDraftsAtom)["a:thread"]).toEqual(draft);
    expect(outbox()).toEqual(expect.arrayContaining([queuedA, queuedC, queued]));
  });
});
