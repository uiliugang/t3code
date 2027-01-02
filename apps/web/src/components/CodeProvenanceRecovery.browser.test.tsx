import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EMPTY_SHELL_STATE } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  AuthSessionId,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import {
  clearSentQuotes,
  readSessionSnapshot,
  rememberSummary,
  useProvenance,
  useTraceCode,
} from "~/codeProvenance";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { reviewEnvironment } from "~/state/review";
import { projectEnvironment } from "~/state/projects";
import { environmentThreadShells } from "~/state/threads";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { ProvenanceDock } from "./CodeProvenance";

const OWNER = scopeThreadRef(EnvironmentId.make("host"), ThreadId.make("a"));
const PEER = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("b"));
const DISCUSSION = ThreadId.make("discussion");
const REVISION = "a".repeat(40);
const FILE_CONTENTS = Array.from({ length: 12 }, (_, index) =>
  index === 9 ? "const limit = 5" : `line ${index + 1}`,
).join("\n");
const SELECTED_LINES = ["const limit = 5"];
const HISTORICAL_LINES = ["historical change"];
const HISTORICAL_FILE_CONTENTS = "old 1\nold 2\nhistorical change\nold 4";
const CURRENT_HISTORICAL_PATH_CONTENTS = "current 1\ncurrent 2\ncurrent 3\ncurrent 4";

function sessionState(
  id: EnvironmentId,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthFilesystemReadScope,
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ],
): AuthSessionState {
  return {
    authenticated: true,
    sessionId: AuthSessionId.make(`${id}-session`),
    scopes: [...scopes],
    auth: {
      policy: "loopback-browser",
      sessionCookieName: "test",
      bootstrapMethods: [],
      sessionMethods: [],
    },
  };
}

function resultWithPatch(patch: string): CodeProvenanceResult {
  return {
    root: "/repo",
    revision: REVISION,
    incomplete: false,
    stale: false,
    segments: [],
    turns: [
      {
        threadId: DISCUSSION,
        runId: RunId.make("run"),
        ordinal: 2,
        title: "Discussion",
        messages: [],
        patch,
        lines: [10],
      },
    ],
  };
}

function installHarness() {
  const shell = Atom.make(EMPTY_SHELL_STATE);
  vi.spyOn(environmentShell, "stateValueAtom").mockImplementation(() => shell);
  const empty = Atom.make(null);
  vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(empty);
  vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(empty);
  const sessionAtoms = new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<AuthSessionState, unknown>>
  >();
  const sessionAtom = (id: EnvironmentId) => {
    let atom = sessionAtoms.get(id);
    if (!atom) {
      atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
        AsyncResult.success(sessionState(id)),
      );
      sessionAtoms.set(id, atom);
    }
    return atom;
  };
  vi.spyOn(environmentSession, "sessionStateAtom").mockImplementation(((id: EnvironmentId) =>
    sessionAtom(id)) as typeof environmentSession.sessionStateAtom);
  const result = resultWithPatch("private patch");
  const file = { contents: FILE_CONTENTS };
  const fileByPath = new Map<string, string>();
  const historicalContents = new Map<string, string>();
  const control = {
    result,
    failRequestPath: null as string | null,
    omitVerifiedLines: false,
    tamperVerifiedLines: false,
    holdPath: null as string | null,
    holdGate: null as PromiseWithResolvers<void> | null,
  };
  const currentContents = (path: string) => fileByPath.get(path) ?? file.contents;
  const recoveredContents = (input: CodeProvenanceInput): string | null => {
    switch (input.version.kind) {
      case "workspace": {
        const contents = currentContents(input.path);
        return fileContentRevision(contents) === input.version.fingerprint ? contents : null;
      }
      case "commit":
        return historicalContents.get(input.version.sha) ?? null;
      case "branch-range":
        return historicalContents.get(input.version.mergeBase) ?? null;
      case "turn":
        return (
          historicalContents.get(
            `${String(input.version.threadId)}:${String(input.version.runId)}:${input.side}`,
          ) ??
          historicalContents.get(
            `${String(input.version.threadId)}:${String(input.version.runId)}`,
          ) ??
          null
        );
      case "working-tree":
        return (
          historicalContents.get(`working-tree:${input.path}:${input.side}`) ??
          historicalContents.get(`working-tree:${input.path}`) ??
          currentContents(input.path)
        );
    }
  };
  const staleResult = (): CodeProvenanceResult => ({
    ...control.result,
    stale: true,
    segments: [],
    turns: [],
    ...(control.result.verifiedLines === undefined
      ? {}
      : { verifiedLines: control.result.verifiedLines }),
  });
  const respond = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: CodeProvenanceInput;
  }): CodeProvenanceResult => {
    const input = target.input;
    if (input.linesDigest === undefined) return control.result;
    if (control.result.stale) return control.result;
    if (control.omitVerifiedLines) return control.result;
    const contents = recoveredContents(input);
    if (contents === null) return staleResult();
    const lines = contents
      .split(/\r?\n/)
      .slice(input.startLine - 1, input.startLine - 1 + input.lines.length);
    if (lines.length !== input.lines.length) return staleResult();
    if (fileContentRevision(JSON.stringify(lines)) !== input.linesDigest) return staleResult();
    return {
      ...control.result,
      verifiedLines: control.tamperVerifiedLines
        ? lines.map((line) => `${line} (tampered)`)
        : lines,
    };
  };
  const request = vi
    .spyOn(reviewEnvironment.codeProvenance, "run")
    .mockImplementation((_registry, target) => {
      if (control.failRequestPath === target.input.path) {
        return Effect.fail({ _tag: "Offline" as const }) as never;
      }
      const gate = control.holdGate;
      if (gate && control.holdPath === target.input.path) {
        control.holdPath = null;
        return Effect.promise(() => gate.promise.then(() => respond(target))) as never;
      }
      return Effect.succeed(respond(target));
    });
  const summary = vi
    .spyOn(reviewEnvironment.codeProvenanceSummary, "run")
    .mockReturnValue(Effect.succeed("model summary"));
  const readFileCalls: Array<{ cwd: string; relativePath: string }> = [];
  vi.spyOn(projectEnvironment, "readFile").mockImplementation((target) => {
    readFileCalls.push(target.input);
    return Atom.make(AsyncResult.failure(Cause.fail(new Error("unexpected read")))) as never;
  });
  const diffFileContents = vi
    .spyOn(reviewEnvironment.diffFileContents, "run")
    .mockReturnValue(Effect.succeed({ oldContents: "", newContents: "" }));
  return {
    shell,
    sessionAtom,
    result,
    request,
    summary,
    readFileCalls,
    diffFileContents,
    file,
    fileByPath,
    historicalContents,
    control,
    respond,
  };
}

function Panel() {
  const trace = useTraceCode(PEER, OWNER);
  return (
    <>
      <button
        onClick={() =>
          void trace?.({
            cwd: "/repo",
            path: "src/retry.ts",
            side: "file",
            version: { kind: "workspace", fingerprint: fileContentRevision(FILE_CONTENTS) },
            lines: SELECTED_LINES,
            startLine: 10,
          })
        }
      >
        Trace
      </button>
      <button
        onClick={() =>
          void trace?.({
            cwd: "/repo",
            path: "src/second.ts",
            side: "file",
            version: { kind: "workspace", fingerprint: fileContentRevision(FILE_CONTENTS) },
            lines: ["line 1"],
            startLine: 1,
          })
        }
      >
        Trace second
      </button>
      <button
        onClick={() =>
          void trace?.({
            cwd: "/repo",
            path: "src/history.ts",
            side: "new",
            version: { kind: "commit", sha: REVISION },
            lines: HISTORICAL_LINES,
            startLine: 3,
          })
        }
      >
        Trace historical
      </button>
      <ProvenanceDock thread={OWNER} editable />
    </>
  );
}

async function renderPanel() {
  return await render(
    <AppAtomRegistryProvider>
      <Panel />
    </AppAtomRegistryProvider>,
  );
}

function storedProvenanceValues(): string[] {
  const values: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith("t3code:code-provenance-quotes:v1:")) {
      values.push(localStorage.getItem(key) ?? "");
    }
  }
  return values;
}

function storedQuotePaths(): string[] {
  return storedProvenanceValues().flatMap((value) => {
    const parsed = JSON.parse(value) as { quotes?: Array<{ path?: string }> };
    return (parsed.quotes ?? []).flatMap((quote) => (quote.path ? [quote.path] : []));
  });
}

function resetProvenanceStore() {
  useProvenance.setState({
    current: null,
    quotes: {},
    summaries: new Map(),
  });
}

it("stores only locators and fingerprints, then re-verifies and restores a draft citation after refresh", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const originalDraft = JSON.stringify({
    draftsByThreadKey: { "host:a": { prompt: "handwritten" } },
  });
  localStorage.setItem("t3code:composer-drafts:v1", originalDraft);
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    const originalQuote = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(originalQuote).toBeDefined();

    const stored = storedProvenanceValues();
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toContain("private patch");
    expect(stored[0]).not.toContain("const limit = 5");
    expect(stored[0]).not.toContain("model summary");
    expect(stored[0]).not.toContain("remote-session");
    expect(harness.summary).not.toHaveBeenCalled();

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.readFileCalls.length = 0;

    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(harness.readFileCalls).toHaveLength(0);
    expect(harness.diffFileContents).not.toHaveBeenCalled();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(harness.request.mock.calls[0]?.[1]).toMatchObject({
      environmentId: PEER.environmentId,
      input: {
        startLine: 10,
        lines: [""],
        linesDigest: fileContentRevision(JSON.stringify(SELECTED_LINES)),
      },
    });
    expect(JSON.stringify(harness.request.mock.calls[0]?.[1]?.input)).not.toContain(
      "const limit = 5",
    );
    expect(harness.summary).not.toHaveBeenCalled();
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toHaveLength(1);
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0]?.text).toBe(
      originalQuote?.text,
    );
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0]?.preview).toBe(
      originalQuote?.preview,
    );
    expect(localStorage.getItem("t3code:composer-drafts:v1")).toBe(originalDraft);
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("clears a revoked citation and its stored locator while keeping the handwritten draft", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const originalDraft = JSON.stringify({ draftsByThreadKey: { "host:a": { prompt: "keep me" } } });
  localStorage.setItem("t3code:composer-drafts:v1", originalDraft);
  await using screen = await renderPanel();
  try {
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    const preview = screen.getByRole("button", { name: "src/retry.ts · L10" });
    await expect.element(preview).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId, [AuthFilesystemReadScope])),
      ),
    );
    await expect.element(screen.getByText(/Source unavailable/)).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("private patch");
    const quote = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(quote?.unavailable).toBe(true);
    expect(quote?.text).toBe("");
    expect(quote?.preview).toBe("");
    expect(localStorage.getItem("t3code:composer-drafts:v1")).toBe(originalDraft);
    expect(harness.summary).not.toHaveBeenCalled();

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId)),
      ),
    );
    await act(() => Promise.resolve());
    expect(document.body.textContent).not.toContain("private patch");
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0]?.unavailable).toBe(true);
    expect(harness.summary).not.toHaveBeenCalled();
  } finally {
    await screen.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("does not restore a stored citation under another auth session identity", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    await first.unmount();
    resetProvenanceStore();
    const stopMountedSession = appAtomRegistry.mount(harness.sessionAtom(PEER.environmentId));
    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success({
          ...sessionState(PEER.environmentId),
          sessionId: AuthSessionId.make("other-session"),
        }),
      ),
    );
    expect(readSessionSnapshot(PEER.environmentId)).toMatchObject({
      kind: "ready",
      sessionId: "other-session",
    });
    await using second = await renderPanel();
    await act(() => Promise.resolve());
    stopMountedSession();
    expect(second.container.isConnected).toBe(true);
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toBeUndefined();
    expect(document.body.textContent).not.toContain("private patch");
    expect(storedProvenanceValues()).toHaveLength(0);
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("keeps a stored citation for reconnect and restores it once the source session answers again", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();

    const stopMountedSession = appAtomRegistry.mount(harness.sessionAtom(PEER.environmentId));
    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.failure(Cause.fail(new Error("offline"))),
      ),
    );
    await using second = await renderPanel();
    await act(() => Promise.resolve());
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toBeUndefined();
    expect(storedProvenanceValues()).toHaveLength(1);
    expect(harness.readFileCalls).toHaveLength(0);
    expect(harness.request).not.toHaveBeenCalled();

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId)),
      ),
    );
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(harness.request).toHaveBeenCalledTimes(1);
    stopMountedSession();
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("does not adopt changed lines after refresh and removes the stale stored citation", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.file.contents = FILE_CONTENTS.replace("const limit = 5", "const limit = 3");

    await using second = await renderPanel();
    await expect.element(second.getByText(/Source unavailable/)).toBeVisible();
    expect(harness.readFileCalls).toHaveLength(0);
    expect(harness.diffFileContents).not.toHaveBeenCalled();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(harness.request.mock.calls[0]?.[1]).toMatchObject({
      environmentId: PEER.environmentId,
      input: {
        startLine: 10,
        lines: [""],
        linesDigest: fileContentRevision(JSON.stringify(SELECTED_LINES)),
        version: { kind: "workspace", fingerprint: fileContentRevision(FILE_CONTENTS) },
      },
    });
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("const limit = 3");
    expect(document.body.textContent).not.toContain("private patch");
    const quote = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(quote?.unavailable).toBe(true);
    expect(quote?.text).toBe("");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("restores a segment citation from current lines after refresh with the same text format", async () => {
  const harness = installHarness();
  harness.control.result = {
    root: "/repo",
    revision: REVISION,
    incomplete: false,
    stale: false,
    segments: [
      {
        start: 10,
        end: 10,
        sha: "b".repeat(40),
        author: "Author",
        time: 123,
        title: "Commit title",
      },
    ],
    turns: [],
  };
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText(/Commit title/)).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    const original = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(original?.text).toContain("L10 " + "b".repeat(40) + " Commit title Author");
    expect(storedProvenanceValues()[0]).not.toContain("Commit title");

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0]?.text).toBe(original?.text);
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0]?.preview).toBe(
      original?.preview,
    );
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("restores every stored citation after refresh without overwriting later records", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);
    const originalByPath = new Map(
      (useProvenance.getState().quotes[scopedThreadKey(OWNER)] ?? []).map((quote) => [
        quote.input.path,
        quote,
      ]),
    );
    expect(originalByPath.size).toBe(2);

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();

    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await expect.element(second.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(harness.request).toHaveBeenCalledTimes(2);
    const restored = useProvenance.getState().quotes[scopedThreadKey(OWNER)] ?? [];
    expect(restored).toHaveLength(2);
    for (const quote of restored) {
      expect(quote.text).toBe(originalByPath.get(quote.input.path)?.text);
      expect(quote.preview).toBe(originalByPath.get(quote.input.path)?.preview);
    }
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);
    expect(harness.summary).not.toHaveBeenCalled();
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("keeps a failed first stored citation for retry while later citations succeed", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.control.failRequestPath = "src/retry.ts";

    const stopMountedSession = appAtomRegistry.mount(harness.sessionAtom(PEER.environmentId));
    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(
      (useProvenance.getState().quotes[scopedThreadKey(OWNER)] ?? []).map(
        (quote) => quote.input.path,
      ),
    ).toEqual(["src/second.ts"]);
    expect(second.container.textContent).not.toContain("src/retry.ts");
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);
    expect(harness.request).toHaveBeenCalledTimes(2);
    expect(harness.request.mock.calls.map(([, call]) => call.input.path)).toEqual([
      "src/retry.ts",
      "src/second.ts",
    ]);

    harness.control.failRequestPath = null;
    harness.request.mockClear();
    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.failure(Cause.fail(new Error("offline"))),
      ),
    );
    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId)),
      ),
    );
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toHaveLength(2);
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);
    stopMountedSession();
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("re-verifies a draft citation when shell.removedAt changes", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const screen = await renderPanel();
  try {
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(screen.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    harness.request.mockClear();
    harness.control.result = { ...harness.control.result, stale: true };

    await act(() =>
      appAtomRegistry.set(harness.shell, {
        ...EMPTY_SHELL_STATE,
        removedAt: new Map([[DISCUSSION, 5]]),
      }),
    );
    await expect.element(screen.getByText(/Source unavailable/)).toBeVisible();
    expect(harness.request).toHaveBeenCalled();
    expect(storedProvenanceValues()).toHaveLength(0);
  } finally {
    await screen.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("removes only the user-deleted citation while another citation is still restoring", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();

    await first.unmount();
    resetProvenanceStore();
    const pending = Promise.withResolvers<void>();
    harness.control.holdPath = "src/second.ts";
    harness.control.holdGate = pending;

    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await second.getByRole("button", { name: "Remove" }).click();
    await act(() => Promise.resolve());
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toBeUndefined();
    expect(second.container.textContent).not.toContain("src/retry.ts");
    expect(storedQuotePaths()).toEqual(["src/second.ts"]);

    await act(() => {
      pending.resolve();
      return Promise.resolve();
    });
    await expect.element(second.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(
      (useProvenance.getState().quotes[scopedThreadKey(OWNER)] ?? []).map(
        (quote) => quote.input.path,
      ),
    ).toEqual(["src/second.ts"]);
    expect(storedQuotePaths()).toEqual(["src/second.ts"]);
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("does not re-insert an in-flight citation after send clears the sent quotes", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();

    await first.unmount();
    resetProvenanceStore();
    const pending = Promise.withResolvers<void>();
    harness.control.holdPath = "src/second.ts";
    harness.control.holdGate = pending;

    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    const key = scopedThreadKey(OWNER);
    const sent = useProvenance.getState().quotes[key];
    expect(sent).toHaveLength(1);
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);

    await act(() => {
      clearSentQuotes(key, sent!);
      return Promise.resolve();
    });
    expect(useProvenance.getState().quotes[key]).toBeUndefined();
    expect(storedQuotePaths()).toEqual([]);

    await act(() => {
      pending.resolve();
      return Promise.resolve();
    });
    await act(() => Promise.resolve());
    expect(useProvenance.getState().quotes[key]).toBeUndefined();
    expect(storedQuotePaths()).toEqual([]);
    expect(second.container.textContent).not.toContain("src/second.ts");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("keeps new citations quoted after send started through a recheck", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  await using screen = await renderPanel();
  try {
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(screen.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    const key = scopedThreadKey(OWNER);
    const sent = useProvenance.getState().quotes[key]!;

    await screen.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(screen.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();

    const latest = useProvenance.getState().quotes[key]!.at(-1);
    await act(() =>
      appAtomRegistry.set(harness.shell, {
        ...EMPTY_SHELL_STATE,
        removedAt: new Map([[DISCUSSION, 5]]),
      }),
    );
    await expect.poll(() => useProvenance.getState().quotes[key]?.at(-1) !== latest).toBe(true);
    await act(() => {
      clearSentQuotes(key, sent);
      return Promise.resolve();
    });
    expect((useProvenance.getState().quotes[key] ?? []).map((quote) => quote.input.path)).toEqual([
      "src/second.ts",
    ]);
    expect(storedQuotePaths()).toEqual(["src/second.ts"]);
  } finally {
    await screen.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("unlocks a summary after refresh only for the same readable selection and session", async () => {
  const harness = installHarness();
  const turn = {
    ...harness.result.turns[0]!,
    messages: [{ id: MessageId.make("m1"), role: "user", text: "private discussion" }],
  };
  const key = "A".repeat(43);
  harness.control.result = {
    ...harness.result,
    turns: [turn],
    summaryKeys: { [fileContentRevision(JSON.stringify(turn))]: key },
  };
  const storageKey = "t3code:code-provenance-summaries:v1";
  localStorage.setItem("t3code:code-provenance", "true");
  await using screen = await renderPanel();
  try {
    const trace = screen.getByRole("button", { name: "Trace", exact: true });
    await trace.click();
    await expect.element(page.getByText("private discussion")).toBeVisible();
    await act(() => rememberSummary(useProvenance.getState().current!, turn, "model summary"));
    await expect.element(page.getByText("model summary", { exact: true })).toBeVisible();
    const stored = sessionStorage.getItem(storageKey);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain(key);
    expect(stored).not.toContain("model summary");
    expect(stored).not.toContain("remote-session");
    await act(resetProvenanceStore);
    await screen.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private discussion")).toBeVisible();
    expect(document.body.textContent).not.toContain("model summary");
    await trace.click();
    await expect.element(page.getByText("model summary", { exact: true })).toBeVisible();
    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId, [AuthFilesystemReadScope])),
      ),
    );
    expect(document.body.textContent).not.toContain("model summary");
    await act(resetProvenanceStore);
    await trace.click();
    expect(useProvenance.getState().summaries.size).toBe(0);
    expect(document.body.textContent).not.toContain("model summary");
    expect(harness.summary).not.toHaveBeenCalled();
  } finally {
    localStorage.clear();
    sessionStorage.removeItem(storageKey);
    vi.restoreAllMocks();
    resetProvenanceStore();
  }
});

it("clears old owner scope locators and summaries on account change but not while waiting", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const screen = await renderPanel();
  try {
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(screen.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    const summaryKey = JSON.stringify([
      String(PEER.environmentId),
      "remote-session",
      "/repo",
      "src/retry.ts",
      "file",
      10,
      { kind: "workspace" },
      REVISION,
      "digest",
    ]);
    useProvenance.setState((state) => ({
      summaries: new Map(state.summaries).set(summaryKey, "model summary"),
    }));

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(OWNER.environmentId),
        AsyncResult.failure(Cause.fail(new Error("offline"))),
      ),
    );
    await act(() => Promise.resolve());
    expect(storedProvenanceValues()).toHaveLength(1);
    expect(useProvenance.getState().summaries.size).toBe(1);

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(OWNER.environmentId),
        AsyncResult.success({
          ...sessionState(OWNER.environmentId),
          sessionId: AuthSessionId.make("host-next"),
        }),
      ),
    );
    await act(() => Promise.resolve());
    expect(useProvenance.getState().quotes[scopedThreadKey(OWNER)]).toBeUndefined();
    expect(useProvenance.getState().summaries.size).toBe(0);
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("private patch");
  } finally {
    await screen.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("hides citations and source data during session revalidation, keeps the stored locator, and re-verifies after it settles", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  await using screen = await renderPanel();
  try {
    await screen.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    const preview = screen.getByRole("button", { name: "src/retry.ts · L10" });
    await expect.element(preview).toBeVisible();
    await preview.click();
    await expect.element(screen.getByText(/private patch/)).toBeVisible();
    expect(storedProvenanceValues()).toHaveLength(1);
    const requestsBefore = harness.request.mock.calls.length;

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.waiting(AsyncResult.success(sessionState(PEER.environmentId))),
      ),
    );
    expect(readSessionSnapshot(PEER.environmentId)).toEqual({ kind: "pending" });
    await expect.element(screen.getByText(/Source unavailable/)).toBeVisible();
    expect(document.body.textContent).not.toContain("private patch");
    expect(document.body.textContent).not.toContain("const limit = 5");
    expect(document.body.textContent).not.toContain("Change source");
    expect(storedProvenanceValues()).toHaveLength(1);
    expect(harness.request).toHaveBeenCalledTimes(requestsBefore);

    await act(() =>
      appAtomRegistry.set(
        harness.sessionAtom(PEER.environmentId),
        AsyncResult.success(sessionState(PEER.environmentId)),
      ),
    );
    await expect.element(screen.getByText(/private patch/)).toBeVisible();
    expect(document.body.textContent).toContain("Change source");
    expect(harness.request.mock.calls.length).toBeGreaterThan(requestsBefore);
    expect(storedProvenanceValues()).toHaveLength(1);
  } finally {
    await screen.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("restores a historical citation from server-verified version lines without reading the workspace", async () => {
  const harness = installHarness();
  harness.control.result = {
    root: "/repo",
    revision: REVISION,
    incomplete: false,
    stale: false,
    segments: [
      {
        start: 3,
        end: 3,
        sha: "c".repeat(40),
        author: "Historian",
        time: 123,
        title: "Historic commit",
      },
    ],
    turns: [],
  };
  harness.fileByPath.set("src/history.ts", CURRENT_HISTORICAL_PATH_CONTENTS);
  harness.historicalContents.set(REVISION, HISTORICAL_FILE_CONTENTS);
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace historical" }).click();
    await expect.element(page.getByText(/Historic commit/)).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/history.ts · L3" })).toBeVisible();
    const original = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(original?.text).toContain("Historic commit Historian\nhistorical change");
    expect(storedProvenanceValues()[0]).not.toContain("historical change");
    expect(JSON.stringify(harness.request.mock.calls.at(-1)?.[1]?.input)).not.toContain(
      "historical change",
    );

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/history.ts · L3" })).toBeVisible();
    expect(harness.readFileCalls).toHaveLength(0);
    expect(harness.diffFileContents).not.toHaveBeenCalled();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(harness.request.mock.calls[0]?.[1]).toMatchObject({
      environmentId: PEER.environmentId,
      input: {
        path: "src/history.ts",
        startLine: 3,
        side: "new",
        version: { kind: "commit", sha: REVISION },
        lines: [""],
        linesDigest: fileContentRevision(JSON.stringify(HISTORICAL_LINES)),
      },
    });
    const restored = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(restored?.text).toBe(original?.text);
    expect(restored?.preview).toBe(original?.preview);
    expect(document.body.textContent).not.toContain("current 3");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("fails closed when an older server omits verifiedLines for a stored citation", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.control.omitVerifiedLines = true;

    await using second = await renderPanel();
    await expect.element(second.getByText(/Source unavailable/)).toBeVisible();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("const limit = 5");
    expect(document.body.textContent).not.toContain("private patch");
    const quote = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(quote?.unavailable).toBe(true);
    expect(quote?.text).toBe("");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("fails closed when recovered lines do not match the stored fingerprint", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.control.tamperVerifiedLines = true;

    await using second = await renderPanel();
    await expect.element(second.getByText(/Source unavailable/)).toBeVisible();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(storedProvenanceValues()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("const limit = 5");
    expect(document.body.textContent).not.toContain("private patch");
    const quote = useProvenance.getState().quotes[scopedThreadKey(OWNER)]?.[0];
    expect(quote?.unavailable).toBe(true);
    expect(quote?.preview).toBe("");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});

it("restores valid stored citations while a mismatched citation fails closed", async () => {
  const harness = installHarness();
  localStorage.setItem("t3code:code-provenance", "true");
  const first = await renderPanel();
  try {
    await first.getByRole("button", { name: "Trace" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/retry.ts · L10" })).toBeVisible();
    await first.getByRole("button", { name: "Trace second" }).click();
    await expect.element(page.getByText("private patch")).toBeVisible();
    await page.getByRole("button", { name: "Quote in draft" }).click();
    await expect.element(first.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    expect(storedQuotePaths().sort()).toEqual(["src/retry.ts", "src/second.ts"]);

    await first.unmount();
    resetProvenanceStore();
    harness.request.mockClear();
    harness.fileByPath.set(
      "src/retry.ts",
      FILE_CONTENTS.replace("const limit = 5", "const limit = 2"),
    );

    await using second = await renderPanel();
    await expect.element(second.getByRole("button", { name: "src/second.ts · L1" })).toBeVisible();
    await expect.element(second.getByText(/Source unavailable/)).toBeVisible();
    expect(harness.readFileCalls).toHaveLength(0);
    expect(harness.diffFileContents).not.toHaveBeenCalled();
    expect(harness.request).toHaveBeenCalledTimes(2);
    expect(harness.request.mock.calls.map(([, call]) => call.input.path)).toEqual([
      "src/retry.ts",
      "src/second.ts",
    ]);
    expect(storedQuotePaths()).toEqual(["src/second.ts"]);
    expect(document.body.textContent).not.toContain("const limit = 5");
    expect(document.body.textContent).not.toContain("const limit = 2");
  } finally {
    await first.unmount().catch(() => {});
    localStorage.clear();
    vi.restoreAllMocks();
    useProvenance.setState(useProvenance.getInitialState());
  }
});
