import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_SHELL_STATE } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  RunId,
  ThreadId,
  type CodeProvenanceResult,
  AuthSessionId,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import { useProvenance, useTraceCode } from "~/codeProvenance";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { reviewEnvironment } from "~/state/review";
import { environmentThreadShells } from "~/state/threads";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { ProvenanceDock } from "./CodeProvenance";

it("shows a peer's evidence in the owning chat and retires the result and open quote when the discussion disappears", async () => {
  const owner = scopeThreadRef(EnvironmentId.make("host"), ThreadId.make("a"));
  const peer = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("b"));
  const discussion = ThreadId.make("discussion");
  const shell = Atom.make(EMPTY_SHELL_STATE);
  using _shell = vi.spyOn(environmentShell, "stateValueAtom").mockImplementation(() => shell);
  const empty = Atom.make(null);
  using _thread = vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(empty);
  using _server = vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(empty);
  const result: CodeProvenanceResult = {
    root: "/repo",
    revision: "a".repeat(40),
    incomplete: false,
    stale: false,
    segments: [],
    turns: [
      {
        threadId: discussion,
        runId: RunId.make("run"),
        ordinal: 1,
        title: "Discussion",
        messages: [],
        patch: "private patch",
        lines: [1],
      },
    ],
  };
  const sessions = Atom.family((id: EnvironmentId) =>
    Atom.make(
      AsyncResult.success<AuthSessionState>({
        authenticated: true,
        sessionId: AuthSessionId.make(id),
        scopes: [
          AuthFilesystemReadScope,
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ],
        auth: {
          policy: "loopback-browser",
          sessionCookieName: "test",
          bootstrapMethods: [],
          sessionMethods: [],
        },
      }),
    ),
  );
  using _session = vi.spyOn(environmentSession, "sessionStateAtom").mockImplementation(sessions);
  using request = vi
    .spyOn(reviewEnvironment.codeProvenance, "run")
    .mockImplementation((_registry, target) =>
      Effect.succeed(
        target.input.linesDigest === undefined ? result : { ...result, verifiedLines: ["secret"] },
      ),
    );
  localStorage.setItem("t3code:code-provenance", "true");
  function Panel() {
    const trace = useTraceCode(peer, owner);
    return (
      <>
        <button
          onClick={() =>
            void trace?.({
              cwd: "/repo",
              path: "app.ts",
              side: "new",
              version: { kind: "working-tree" },
              lines: ["secret"],
              startLine: 1,
            })
          }
        >
          Trace
        </button>
        <ProvenanceDock thread={owner} editable />
      </>
    );
  }
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Panel />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    const preview = screen.getByRole("button", { name: "app.ts · L1" });
    await expect.element(preview).toBeVisible();
    expect(useProvenance.getState().quotes[scopedThreadKey(owner)]).toHaveLength(1);
    expect(screen.container.textContent).not.toContain("private patch");
    await preview.click();
    await expect.element(screen.getByText(/private patch/)).toBeVisible();
    await screen.getByRole("button", { name: "Change source" }).click();
    await expect.element(page.getByText("private patch", { exact: true })).toBeVisible();
    const pending = Promise.withResolvers<CodeProvenanceResult>();
    request.mockReturnValueOnce(Effect.promise(() => pending.promise));
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await act(() =>
      appAtomRegistry.set(shell, { ...EMPTY_SHELL_STATE, removedAt: new Map([[discussion, 5]]) }),
    );
    await act(() => pending.resolve(result));
    expect(document.body.textContent).not.toContain("private patch");
    expect(useProvenance.getState().current).toBeNull();
    request.mockReturnValue(Effect.succeed({ ...result, turns: [] }));
    await preview.click();
    await expect.element(screen.getByText("Source unavailable")).toBeVisible();
    expect(document.body.textContent).not.toContain("private patch");
    expect(request.mock.calls.every(([, call]) => call.environmentId === peer.environmentId)).toBe(
      true,
    );
  } finally {
    localStorage.removeItem("t3code:code-provenance");
    useProvenance.setState(useProvenance.getInitialState());
  }
});
