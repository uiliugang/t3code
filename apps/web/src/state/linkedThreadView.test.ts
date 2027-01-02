import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkedThreadSurface } from "../linkedThreadSurface";
import {
  selectThreadRightPanelState,
  threadSurfaceId,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useConnectLinkedEnvironment } from "./linkedThreadView";

const pairing = vi.hoisted(() => ({
  navigate: vi.fn(),
  finish: vi.fn(),
  setState: vi.fn(),
  presentationsAtom: null as unknown as Atom.Writable<
    ReadonlyMap<EnvironmentId, { readonly connection: { readonly phase: string } }>
  >,
}));

vi.mock("@effect/atom-react", () => ({
  useAtom: () => [{ phase: "idle" }, pairing.setState],
  useAtomSet: () => vi.fn(),
  useAtomValue: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => pairing.navigate,
  useRouter: () => ({ state: { location: { href: "/env-1/thread-A" } } }),
}));
vi.mock("../connection/onboarding", () => ({
  connectPairing: "connect",
  reachesEnvironment: "reaches",
}));
vi.mock("./peerLinks", () => ({
  peerLinkEnvironment: { pairClient: { permissionAtom: vi.fn() } },
}));
vi.mock("./presentation", async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  pairing.presentationsAtom = EffectAtom.keepAlive(
    EffectAtom.make<
      ReadonlyMap<EnvironmentId, { readonly connection: { readonly phase: string } }>
    >(new Map()),
  );
  return {
    environmentPresentations: {
      presentationsAtom: pairing.presentationsAtom,
    },
  };
});
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === "connect") return pairing.finish;
    if (command === "reaches") return async () => ({ _tag: "Success", value: true });
    return async () => ({
      _tag: "Success",
      value: {
        type: "credential",
        environmentId: EnvironmentId.make("env-2"),
        label: "Remote",
        urls: ["http://127.0.0.1:1234"],
        credential: "fixture",
      },
    });
  },
}));
vi.mock("./environments", () => ({}));
vi.mock("./query", () => ({}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ sideThreadOpenTarget: "panel" }),
}));

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-A"));
const remoteRef = scopeThreadRef(EnvironmentId.make("env-2"), ThreadId.make("remote"));

function watchPresentationsSubscription() {
  const subscribed = Promise.withResolvers<void>();
  const originalSubscribe = appAtomRegistry.subscribe.bind(appAtomRegistry);
  const spy = vi.spyOn(appAtomRegistry, "subscribe").mockImplementation(((
    atom: unknown,
    listener: never,
    options?: never,
  ) => {
    if (atom === pairing.presentationsAtom) subscribed.resolve();
    return originalSubscribe(atom as never, listener, options);
  }) as typeof appAtomRegistry.subscribe);
  return { subscribed, spy };
}

describe("useConnectLinkedEnvironment", () => {
  it.each([
    {
      choice: "switches tabs",
      act: () => useRightPanelStore.getState().activateSurface(ref, "diff"),
      activeSurfaceId: "diff",
      isOpen: true,
    },
    {
      choice: "hides the panel",
      act: () => useRightPanelStore.getState().close(ref),
      activeSurfaceId: "diff",
      isOpen: false,
    },
    {
      choice: "keeps the linked tab selected",
      activeSurfaceId: threadSurfaceId(ref, remoteRef),
      isOpen: true,
    },
  ])(
    "waits for connection readiness and respects the panel when the user $choice during pairing",
    async ({ act, activeSurfaceId, isOpen }) => {
      const surface = linkedThreadSurface({
        viaEnvironmentId: ref.environmentId,
        environmentId: remoteRef.environmentId,
        threadId: remoteRef.threadId,
        label: "Remote",
        title: null,
      });
      useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
      appAtomRegistry.set(
        pairing.presentationsAtom,
        new Map([
          [ref.environmentId, { connection: { phase: "connected" } }],
          [remoteRef.environmentId, { connection: { phase: "connecting" } }],
        ]),
      );
      const store = useRightPanelStore.getState();
      store.open(ref, "diff");
      store.openLinkedThread(ref, surface);
      const requested = Promise.withResolvers<void>();
      const response = Promise.withResolvers<{ _tag: "Success" }>();
      const { subscribed, spy } = watchPresentationsSubscription();
      using _spy = spy;
      pairing.navigate.mockClear();
      pairing.setState.mockClear();
      pairing.finish.mockImplementationOnce(() => {
        requested.resolve();
        return response.promise;
      });

      const result = useConnectLinkedEnvironment(ref, surface).connect();
      await requested.promise;
      response.resolve({ _tag: "Success" });
      await subscribed.promise;
      // While the newly registered environment is still connecting, keep the read-only tab intact.
      expect(pairing.navigate).not.toHaveBeenCalled();
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref),
      ).toMatchObject({
        activeSurfaceId: surface.id,
        isOpen: true,
      });

      act?.();
      appAtomRegistry.set(
        pairing.presentationsAtom,
        new Map([
          [ref.environmentId, { connection: { phase: "connected" } }],
          [remoteRef.environmentId, { connection: { phase: "connected" } }],
        ]),
      );

      expect(await result).toEqual({ type: "connected" });
      expect(pairing.navigate).not.toHaveBeenCalled();
      const panelState = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      expect(panelState).toMatchObject({
        activeSurfaceId,
        isOpen,
      });
      expect(panelState.surfaces.some((entry) => entry.id === surface.id)).toBe(false);
    },
  );

  it.each([
    {
      reason: "enters an error phase",
      settle: async () => {
        appAtomRegistry.set(
          pairing.presentationsAtom,
          new Map([
            [ref.environmentId, { connection: { phase: "connected" } }],
            [remoteRef.environmentId, { connection: { phase: "error" } }],
          ]),
        );
      },
      useFakeTimers: false,
    },
    {
      reason: "times out while connecting",
      settle: async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      },
      useFakeTimers: true,
    },
  ])(
    "keeps the read-only tab intact when the post-pairing socket $reason",
    async ({ settle, useFakeTimers }) => {
      if (useFakeTimers) vi.useFakeTimers();
      try {
        const surface = linkedThreadSurface({
          viaEnvironmentId: ref.environmentId,
          environmentId: remoteRef.environmentId,
          threadId: remoteRef.threadId,
          label: "Remote",
          title: null,
        });
        useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
        appAtomRegistry.set(
          pairing.presentationsAtom,
          new Map([
            [ref.environmentId, { connection: { phase: "connected" } }],
            [remoteRef.environmentId, { connection: { phase: "connecting" } }],
          ]),
        );
        const store = useRightPanelStore.getState();
        store.open(ref, "diff");
        store.openLinkedThread(ref, surface);
        const requested = Promise.withResolvers<void>();
        const response = Promise.withResolvers<{ _tag: "Success" }>();
        const { subscribed, spy } = watchPresentationsSubscription();
        using _spy = spy;
        pairing.navigate.mockClear();
        pairing.setState.mockClear();
        pairing.finish.mockImplementationOnce(() => {
          requested.resolve();
          return response.promise;
        });

        const result = useConnectLinkedEnvironment(ref, surface).connect();
        await requested.promise;
        response.resolve({ _tag: "Success" });
        await subscribed.promise;
        await settle();

        expect(await result).toEqual({ type: "unreachable", label: "Remote" });
        expect(pairing.setState).toHaveBeenLastCalledWith({
          phase: "unreachable",
          label: "Remote",
        });
        expect(pairing.navigate).not.toHaveBeenCalled();
        expect(
          selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref),
        ).toMatchObject({
          activeSurfaceId: surface.id,
          isOpen: true,
        });
      } finally {
        if (useFakeTimers) vi.useRealTimers();
      }
    },
  );

  it("keeps the task backlink on the read-only page until its own host connects", async () => {
    const surface = linkedThreadSurface({
      viaEnvironmentId: ref.environmentId,
      environmentId: remoteRef.environmentId,
      threadId: remoteRef.threadId,
      label: "Remote",
      title: null,
    });
    const setRemote = (phase: string) =>
      appAtomRegistry.set(
        pairing.presentationsAtom,
        new Map([
          [ref.environmentId, { connection: { phase: "connected" } }],
          [remoteRef.environmentId, { connection: { phase } }],
        ]),
      );
    setRemote("connecting");
    const { subscribed, spy } = watchPresentationsSubscription();
    using _spy = spy;
    pairing.navigate.mockClear();
    pairing.finish.mockResolvedValueOnce({ _tag: "Success" });
    const result = useConnectLinkedEnvironment(null, surface).connect({ stayOnPage: true });
    await subscribed.promise;
    expect(pairing.finish).toHaveBeenCalledWith(
      expect.objectContaining({ expectedEnvironmentId: remoteRef.environmentId }),
    );
    setRemote("connected");
    expect((await result).type).toBe("connected");
    expect(pairing.navigate).not.toHaveBeenCalled();
  });

  it("does not report connected when the linked tab closes before the socket connects", async () => {
    const surface = linkedThreadSurface({
      viaEnvironmentId: ref.environmentId,
      environmentId: remoteRef.environmentId,
      threadId: remoteRef.threadId,
      label: "Remote",
      title: null,
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
    appAtomRegistry.set(
      pairing.presentationsAtom,
      new Map([
        [ref.environmentId, { connection: { phase: "connected" } }],
        [remoteRef.environmentId, { connection: { phase: "connecting" } }],
      ]),
    );
    const store = useRightPanelStore.getState();
    store.open(ref, "diff");
    store.openLinkedThread(ref, surface);
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<{ _tag: "Success" }>();
    pairing.navigate.mockClear();
    pairing.setState.mockClear();
    pairing.finish.mockImplementationOnce(() => {
      requested.resolve();
      return response.promise;
    });

    const result = useConnectLinkedEnvironment(ref, surface).connect();
    await requested.promise;
    store.removeSurface(ref, surface.id);
    response.resolve({ _tag: "Success" });

    expect(await result).toEqual({ type: "unreachable", label: "Remote" });
    expect(pairing.setState).toHaveBeenLastCalledWith({ phase: "idle" });
    expect(pairing.navigate).not.toHaveBeenCalled();
  });
});
