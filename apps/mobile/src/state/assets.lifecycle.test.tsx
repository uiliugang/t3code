import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connection: null as unknown,
  query: vi.fn(),
  execute: vi.fn(),
}));
vi.mock("./session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => state.connection },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("./presentation", () => ({ useEnvironmentPresentation: vi.fn() }));
vi.mock("./query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../lib/attachmentDownload", () => ({ downloadNoiseFile: vi.fn() }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.query }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: state.execute,
}));

import { useRefreshAssetUrl } from "./assets";

it("resolves video URLs on the child's first playback effect and renews the lease on reopen", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.connection = Atom.make({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } });
  state.query.mockReturnValue(Atom.make(AsyncResult.initial()));
  state.execute.mockResolvedValue(
    AsyncResult.success({ relativeUrl: "/api/assets/clip.mp4", expiresAt: 1 }),
  );
  const attempts: Array<Promise<string | null>> = [];
  function Player({ resolve }: { resolve: () => Promise<string | null> }) {
    useEffect(() => {
      attempts.push(resolve());
    }, [resolve]);
    return null;
  }
  function Preview() {
    const resolve = useRefreshAssetUrl(EnvironmentId.make("video-host"), {
      _tag: "media-file",
      threadId: ThreadId.make("video-thread"),
      path: "/repo/clip.mp4",
    });
    return <Player resolve={resolve} />;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Preview />));
    await expect(attempts[0]).resolves.toBe("https://host.test/api/assets/clip.mp4");
    const firstSignal = state.execute.mock.calls[0]![2].signal as AbortSignal;
    expect(firstSignal.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(firstSignal.aborted).toBe(true);
    await act(async () => root.render(<Preview />));
    await expect(attempts[1]).resolves.toBe("https://host.test/api/assets/clip.mp4");
    const reopenedSignal = state.execute.mock.calls[1]![2].signal as AbortSignal;
    expect(reopenedSignal.aborted).toBe(false);
    expect(reopenedSignal).not.toBe(firstSignal);
  } finally {
    await act(async () => root.unmount());
  }
});
