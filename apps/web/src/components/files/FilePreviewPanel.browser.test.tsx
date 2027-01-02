import { DEFAULT_THEMES, preloadHighlighter, VirtualizedFile } from "@pierre/diffs";
import {
  EnvironmentId,
  ThreadId,
  ProjectReadFileError,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { isMacPlatform } from "~/lib/utils";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  optimistic: null as ProjectReadFileResult | null,
  optimisticListeners: new Set<() => void>(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUrlForRevision: null as
    | ((revision: string | null | undefined) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@t3tools/contracts").AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  readPreparedConnection: () => ({ httpBaseUrl: "http://environment.test" }) as never,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@t3tools/contracts").AssetResource | null,
    revision?: string | null,
  ) => {
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision ? state.assetUrlForRevision(revision) : state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((path: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/${path}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
      verifyUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: ({
    onRefreshSelectedFile,
    onToggleLayout,
    onSelectedFilesChange,
  }: {
    onRefreshSelectedFile?: () => void;
    onToggleLayout?: () => void;
    onSelectedFilesChange?: (paths: readonly string[]) => void;
  }) => (
    <div role="tree">
      <button
        type="button"
        onClick={() => onSelectedFilesChange?.(["a.txt", "docs/b.txt", "c.txt"])}
      >
        Select three files
      </button>
      {onRefreshSelectedFile ? (
        <button type="button" onClick={onRefreshSelectedFile}>
          Refresh workspace files
        </button>
      ) : null}
      {onToggleLayout ? (
        <button type="button" onClick={onToggleLayout}>
          Toggle file tree layout
        </button>
      ) : null}
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => {
    // Like the real query, an unsaved edit re-renders the panel and wins over the read.
    const optimistic = useSyncExternalStore(
      (listener) => {
        state.optimisticListeners.add(listener);
        return () => state.optimisticListeners.delete(listener);
      },
      () => state.optimistic,
    );
    return {
      data: optimistic ?? state.file,
      error: null,
      isPending: false,
      readError: state.readError,
      isNotFile: false,
      isFile: true,
      changedOnDisk: false,
      isOverwriting: false,
      refresh: state.fileRefresh,
    };
  },
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFile: () =>
    state.optimistic && {
      saved: false,
      data: state.optimistic,
      replaces: [],
      changedOnDisk: false,
    },
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
    for (const listener of state.optimisticListeners) listener();
  },
  confirmProjectFileQueryData: () => true,
}));

import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import FilePreviewPanel from "./FilePreviewPanel";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { useComposerDraftStore } from "~/composerDraftStore";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup(renderMarkdown: boolean | null = null) {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  if (renderMarkdown === null) localStorage.removeItem(keys[1]!);
  else localStorage.setItem(keys[1]!, JSON.stringify(renderMarkdown));
  state.file = null;
  state.readError = null;
  state.fileRefresh.mockReset();
  state.optimistic = null;
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  {
    relativePath = "tasks.md",
    revealLine = null,
    revealRequestId = 0,
    contents = "- [ ] Keep the rest of this file\n",
  }: {
    relativePath?: string;
    revealLine?: number | null;
    revealRequestId?: number;
    contents?: string;
  } = {},
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : 32,
    truncated,
  };
  return filePreview(relativePath, { revealLine, revealRequestId });
}

function filePreview(
  relativePath: string | null,
  {
    revealLine = null,
    revealRequestId = 0,
    workspaceMutationId = null,
    thread = threadRef,
  }: {
    revealLine?: number | null;
    revealRequestId?: number;
    workspaceMutationId?: string | null;
    thread?: typeof threadRef;
  } = {},
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={thread}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={revealLine}
      revealRequestId={revealRequestId}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", { workspaceMutationId });
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

async function selectSourceLines(root: ShadowRoot, from: number, keys: string) {
  await userEvent.click(root.querySelector<HTMLElement>(`[data-line="${from}"]`)!);
  await vi.waitFor(() => {
    expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    expect(root.querySelector("[data-caret]")).not.toBeNull();
  });
  // Anchor the selection at the start of the file regardless of the click column.
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}{ArrowUp}{/Meta}" : "{Control>}{Home}{/Control}",
  );
  await userEvent.keyboard(`{Shift>}${keys}{/Shift}`);
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await getSyntaxHighlighterPromise("typescript");
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("does not undo a reload from disk back over the reloaded file", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));

    editor()!.focus();
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    expect(state.optimistic?.contents ?? "const server = 2;\n").toBe("const server = 2;\n");
    expect(editor()?.textContent).toContain("server = 2");
  });

  it("types without setting up the file viewer again on every key", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = { relativePath: "server.ts", contents: "", byteLength: 0, truncated: false };
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(filePreview("server.ts"));
    const editor = await vi.waitFor(() => {
      const content = screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
      expect(content).toBeTruthy();
      return content!;
    });
    await userEvent.click(editor);
    await vi.waitFor(() => expect(deepActiveElement()).toBe(editor));
    // The first key turns the loaded file into an edited one.
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(editor.textContent).toContain("a"));

    using setOptions = vi.spyOn(VirtualizedFile.prototype, "setOptions");
    await userEvent.keyboard("b");
    await vi.waitFor(() => expect(editor.textContent).toContain("ab"));
    expect(setOptions, "typing set up the file viewer again").not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Copy contents" }).click();
    expect(copy).toHaveBeenCalledExactlyOnceWith("ab");
    // Closing the file flushes its save session.
    await screen.rerender(<div />);
    await vi.waitFor(() =>
      expect(state.writeFile).toHaveBeenLastCalledWith({
        environmentId,
        input: { cwd: "/workspace", relativePath: "server.ts", contents: "ab", ifRevisions: [] },
      }),
    );
  });

  it("does not rewrite a file with mixed line endings reloaded from disk", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    // The editor reports one line ending for the whole file.
    await screen.rerender(file("const server = 2;\r\nconst port = 3;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("port = 3"));
    expect(state.optimistic).toBeNull();

    await vi.waitFor(() => expect(editor()?.getAttribute("contenteditable")).toBe("true"));
    await userEvent.click(editor()!);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform)
        ? "{Meta>}{ArrowUp}{/Meta}x"
        : "{Control>}{Home}{/Control}x",
    );
    await vi.waitFor(() => expect(editor()?.textContent).toContain("xconst server"));
    expect(state.optimistic?.contents).toContain("xconst server");
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const server = 2;\r\nconst port = 3;\n"),
    );
  });

  it("drops a comment draft whose line a reload from disk removed, so lines can be commented again", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const lineNumber = (line: number) =>
      [...document.querySelectorAll("*")]
        .map((element) =>
          element.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`),
        )
        .find((cell) => cell != null);

    await using screen = await render(file("const a = 1;\nconst b = 2;\nconst c = 3;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeDefined());
    await userEvent.click(lineNumber(3)!);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Unsent note");

    await screen.rerender(file("const a = 1;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeUndefined());
    await userEvent.click(lineNumber(1)!);
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L1" }))
      .toBeInTheDocument();
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await getSyntaxHighlighterPromise("typescript");
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("returns a file opened from a line link to where it was scrolled after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const linkedFile = () => {
      state.file = {
        relativePath: "linked.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview("linked.ts", { revealLine: 200, revealRequestId: 1 })}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(linkedFile());
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(1000));
    // A wheel event is how the user takes the scroll position over from the reveal.
    scroller()!.dispatchEvent(new WheelEvent("wheel"));
    scroller()!.scrollTop = 9000;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(9000));

    await screen.rerender(<div />);
    await vi.waitFor(() => expect(scroller()).toBeNull());
    await screen.rerender(linkedFile());

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(0));
    expect(scroller()?.scrollTop).toBe(9000);
  });

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await getSyntaxHighlighterPromise("text");
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, {
            revealLine: reveal?.line ?? null,
            revealRequestId: reveal?.requestId ?? 0,
          })}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      label,
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await getSyntaxHighlighterPromise("markdown");

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div
          style={{
            width: "100%",
            marginTop: 80,
            height: 400,
            display: "flex",
            flexDirection: "column",
          }}
        >
          {filePreview("notes.md", { thread: { environmentId, threadId: ThreadId.make(label) } })}
        </div>,
      );
      await screen.getByRole("button", { name: "Show markdown source", exact: true }).click();

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(shadowRoot()?.querySelector('[data-content][contenteditable="true"]')).toBeTruthy(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      // Native drag autoscroll moves one step per frame, so a slow runner can take seconds to
      // cross a window. Scroll a few rows at a time instead, extending the drag after each step.
      const reachedTarget = () => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        return direction === "down"
          ? firstMounted >= targetFirstMounted
          : firstMounted <= targetFirstMounted;
      };
      for (let step = 0; step < 20 && !reachedTarget(); step++) {
        scroller.scrollTop += (direction === "down" ? 20 : -20) * startRect.height;
        await vi.waitFor(() => {
          const topLine = String(Math.floor(scroller.scrollTop / startRect.height) + 1);
          expect([...rows()].some((row) => row.getAttribute("data-line") === topLine)).toBe(true);
        });
        await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      }
      expect(reachedTarget()).toBe(true);
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it.each([null, false, true])(
    "still toggles and saves tasks with legacy preference %s",
    async (preference) => {
      using _settings = setup(preference);
      await using screen = await render(markdownPreview(false));
      // The virtualized list mounts its pieces after measuring the viewport.
      await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
      using _timers = fakeTimers();
      const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(checkbox).not.toBeNull();
      expect(checkbox.disabled).toBe(false);
      await act(async () => checkbox.click());
      await vi.advanceTimersByTimeAsync(500);
      expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "tasks.md",
          contents: "- [x] Keep the rest of this file\n",
          ifRevisions: [],
        },
      });
    },
  );

  it("keeps Source local to the current file opening", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    await screen.getByRole("button", { name: "Show markdown source", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown", exact: true }))
      .toBeVisible();
    await screen.rerender(markdownPreview(false));
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown", exact: true }))
      .toBeVisible();
    await screen.rerender(markdownPreview(false, { relativePath: "other.md" }));
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source", exact: true }))
      .toBeVisible();
    await screen.rerender(markdownPreview(false));
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source", exact: true }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Show markdown source", exact: true }).click();
    await screen.rerender(markdownPreview(false, { revealRequestId: 1 }));
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source", exact: true }))
      .toBeVisible();
    expect(localStorage.getItem("t3code.renderMarkdown")).toBeNull();
  });

  it("renders first-line links while preserving specific source-line reveals", async () => {
    using _settings = setup();
    await using screen = await render(
      markdownPreview(false, { revealLine: 1, revealRequestId: 1 }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source", exact: true }))
      .toBeVisible();
    await screen.rerender(markdownPreview(false, { revealLine: 2, revealRequestId: 2 }));
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown", exact: true }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Show rendered markdown", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Show markdown source", exact: true }))
      .toBeVisible();
    await screen.rerender(markdownPreview(false, { revealLine: 2, revealRequestId: 3 }));
    await expect
      .element(screen.getByRole("button", { name: "Show rendered markdown", exact: true }))
      .toBeVisible();
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("workspace image previews", () => {
  it("keeps an unchanged image loaded across commands and reloads it on refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.assetUrl = {
      _tag: "Success",
      url: "/favicon-16x16.png",
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const image = () => screen.container.querySelector("img[src^='/favicon-16x16.png']");
    await using screen = await render(
      filePreview("diagram.png", { workspaceMutationId: "mutation-1" }),
    );
    await vi.waitFor(() => expect(image()).not.toBeNull(), { timeout: 5_000 });
    const loaded = image();

    await screen.rerender(filePreview("diagram.png", { workspaceMutationId: "mutation-2" }));
    expect(image(), "an unchanged image was remounted").toBe(loaded);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await vi.waitFor(() => expect(image()).not.toBe(loaded));
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    using _settings = setup();
    using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const isPdf = relativePath.endsWith(".pdf");
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, { workspaceMutationId }));
    const shownIframeSrc = () =>
      screen.container.querySelector('iframe:not([aria-hidden="true"])')?.getAttribute("src");
    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v1Url)).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v2Url)).toBe(true));
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("rendered Markdown select all", () => {
  it("copies the whole chunked file with its own line endings", async () => {
    using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { contents, relativePath: "cr.md" })}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("copies only a word selected inside the preview", async () => {
    using _settings = setup();
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, {
          contents: "---\ntitle: Internal draft\n---\n\nHello\n",
          relativePath: "draft.md",
        })}
      </div>,
    );
    await userEvent.dblClick(screen.getByText("Hello"));
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied?.trim()).toBe("Hello");
  });

  it("copies every section when the native Select All command runs", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 500 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { contents, relativePath: "long.md" })}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // The context menu's and Edit menu's Select All run this command, not a key event.
    document.execCommand("selectAll");
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      // Unhandled, the browser copies the selection as the page renders it.
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toContain("Section 0");
    expect(copied).toContain("Section 250");
    expect(copied).toContain("Section 499");
  });

  it("keeps a selection's start while it is dragged across offscreen sections", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 2000 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { contents, relativePath: "dragged.md" })}
      </div>,
    );
    const paragraphText = (index: number) =>
      [...document.querySelectorAll("p")].find(
        (paragraph) => paragraph.textContent === `Paragraph ${index}.`,
      )?.firstChild ?? null;
    const start = await vi.waitFor(() => {
      const text = paragraphText(1);
      expect(text).not.toBeNull();
      return text!;
    });
    await userEvent.click(start.parentElement!);
    const selection = document.getSelection()!;
    const selectionChange = () =>
      new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
    let changed = selectionChange();
    selection.setBaseAndExtent(start, 5, start, 6);
    await changed;
    const scroller = document.querySelector<HTMLElement>("[data-file-content-focus]")!;
    // A drag that scrolls the list moves the selection's end onto each newly shown row.
    let focus: Node = start;
    let end = paragraphText(1000);
    while (!end) {
      scroller.scrollTop += 3000;
      await vi.waitFor(() => {
        const bottom = scroller.getBoundingClientRect().bottom;
        const shown = [...document.querySelectorAll("p")].findLast(
          (paragraph) =>
            paragraph.textContent?.startsWith("Paragraph") &&
            paragraph.getBoundingClientRect().top < bottom,
        )?.firstChild;
        expect(shown && shown !== focus).toBe(true);
        focus = shown!;
      });
      changed = selectionChange();
      selection.extend(focus, 4);
      await changed;
      end = paragraphText(1000);
    }
    selection.extend(end, 4);
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toMatch(/^raph 1\./);
    expect(copied).toContain("Section 600");
    expect(copied).toMatch(/Section 1000\n+Para$/);
  });
});

describe("rendered Markdown keyboard scrolling", () => {
  const longMarkdown = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
  ).join("\n");
  const withAppCss = () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    return { [Symbol.dispose]: () => style.remove() };
  };
  const scroller = () => {
    const list = document.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(list).not.toBeNull();
    return list!;
  };

  it("scrolls with PageDown after clicking the rendered text", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { relativePath: "long.md", contents: longMarkdown })}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    await userEvent.click(heading);
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });

  it("pages with Space and Shift+Space instead of typing into the composer", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const typed: string[] = [];
    const redirect = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event)) return;
      event.preventDefault();
      typed.push(event.key);
    };
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { contents: longMarkdown, relativePath: "long.md" })}
      </div>,
    );
    window.addEventListener("keydown", redirect, true);
    using _redirect = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
    };
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
    const scrollEnd = () =>
      new Promise((resolve) => scroller().addEventListener("scrollend", resolve, { once: true }));
    const settled = scrollEnd();
    await userEvent.keyboard(" ");
    await settled;
    expect(typed).toEqual([]);
    const paged = scroller().scrollTop;
    expect(paged).toBeGreaterThan(0);
    await userEvent.keyboard("{Shift>} {/Shift}");
    // The smooth scroll back can end a few pixels short of the top under load.
    await vi.waitFor(() => expect(scroller().scrollTop).toBeLessThan(paged));
    expect(typed).toEqual([]);
  });

  it.each([
    ["focus moves into the panel", undefined],
    ["a tree row opens the file", "[data-file-content-focus]"],
  ])("scrolls with PageDown once %s", async (_case, selector) => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        style={{ height: 600, display: "flex", flexDirection: "column" }}
      >
        <div data-right-panel-surface-content style={{ display: "contents" }}>
          {markdownPreview(false, { relativePath: "long.md", contents: longMarkdown })}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("h2")).not.toBeNull();
      expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    });
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    if (selector) focus.request({ area: "panel", selector });
    else focus.focus("panel");
    await vi.waitFor(() => expect(document.activeElement).toBe(scroller()));
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });
});

describe("rendered Markdown fragment links", () => {
  it("scrolls to a heading in a piece the list has not mounted yet", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sections = Array.from(
      { length: 40 },
      (_, index) => `## Part ${index}\n\n${"Words. ".repeat(80)}`,
    );
    const contents = `[Jump](#bottom-section)\n\n## Setup\n\n${sections.join("\n\n")}\n\n## Bottom Section\n\n<a id="setup">Explicit</a> [Back](#setup-1)\n`;
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, { contents, relativePath: "long.md" })}
      </div>,
    );
    const link = screen.getByRole("link", { name: "Jump" });
    await expect.element(link).toBeVisible();
    expect(document.getElementById("user-content-bottom-section")).toBeNull();
    await userEvent.click(link);
    await expect.element(screen.getByRole("heading", { name: "Bottom Section" })).toBeInViewport();
    // The later explicit id="setup" takes the slug, so the earlier heading is setup-1.
    await userEvent.click(screen.getByRole("link", { name: "Back" }));
    await expect.element(screen.getByRole("heading", { name: "Setup" })).toBeInViewport();
  });
});
describe("rendered Markdown relative images", () => {
  it.each([["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"]])(
    "resolves relative images in %s against its folder",
    async (relativePath, expectedPath) => {
      using _settings = setup();
      await using _screen = await render(
        markdownPreview(false, { contents: "![diagram](diagram.png)\n", relativePath }),
      );
      await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
      expect(state.assetResources).toContainEqual(
        expect.objectContaining({ _tag: "media-file", path: expectedPath }),
      );
    },
  );
});

describe("source file highlight quoting", () => {
  it("comments on the selected occurrence in rendered Markdown using its source lines", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents =
      "---\ntitle: Test\n---\n\n**Repeated**\n\n**Repeated**\nNext line\n\n[ref]: ./file.md";
    await using screen = await render(
      <div className="flex h-96 flex-col">{markdownPreview(false, { contents })}</div>,
    );
    const second = await vi.waitFor(() => {
      const matches = screen.container.querySelectorAll("strong");
      expect(matches).toHaveLength(2);
      return matches[1]!;
    });
    await userEvent.dblClick(second);
    await userEvent.click(
      await vi.waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[aria-label="Comment on selection"]',
        );
        expect(button).not.toBeNull();
        return button!;
      }),
    );
    await screen.getByRole("textbox", { name: "Comment on lines L7" }).fill("Clarify this");
    await screen.getByRole("button", { name: "Comment", exact: true }).click();
    const comments = useComposerDraftStore.getState().getComposerDraft(threadRef)?.reviewComments;
    expect(comments?.at(-1)).toMatchObject({
      filePath: "tasks.md",
      startIndex: 6,
      endIndex: 6,
      text: "Clarify this",
      diff: "**Repeated**",
    });
    useComposerDraftStore.getState().removeReviewComment(threadRef, comments!.at(-1)!.id);
  });

  const selectMarkdownTextNode = (element: HTMLElement, expectedText: string) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let textNode: Text | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push(node as Text);
      if (node.nodeValue?.trim() === expectedText) {
        textNode = node as Text;
        break;
      }
    }
    const range = document.createRange();
    if (textNode !== null) {
      expect(textNode.nodeType).toBe(Node.TEXT_NODE);
      const matchStart = textNode.data.indexOf(expectedText);
      range.setStart(textNode, matchStart >= 0 ? matchStart : 0);
      range.setEnd(
        textNode,
        matchStart >= 0 ? matchStart + expectedText.length : textNode.data.length,
      );
    } else {
      const joined = nodes.map((node) => node.data).join("");
      const matchStart = joined.indexOf(expectedText);
      expect(matchStart).toBeGreaterThanOrEqual(0);
      const matchEnd = matchStart + expectedText.length;
      let offset = 0;
      let startNode: Text | null = null;
      let startOffset = 0;
      let endNode: Text | null = null;
      let endOffset = 0;
      for (const node of nodes) {
        const next = offset + node.data.length;
        if (startNode === null && matchStart < next) {
          startNode = node;
          startOffset = matchStart - offset;
        }
        if (matchEnd <= next) {
          endNode = node;
          endOffset = matchEnd - offset;
          break;
        }
        offset = next;
      }
      expect(startNode).not.toBeNull();
      expect(endNode).not.toBeNull();
      range.setStart(startNode!, startOffset);
      range.setEnd(endNode!, endOffset);
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  };

  const assertMarkdownCommentCases = async (
    cases: ReadonlyArray<{
      readonly contents: string;
      readonly selector: string;
      readonly matchIndex: number;
      readonly text: string;
      readonly expectedLineLabel: string;
    }>,
  ) => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };

    for (const testCase of cases) {
      await using screen = await render(
        <div className="flex h-96 flex-col">
          {markdownPreview(false, { contents: testCase.contents })}
        </div>,
      );
      const target = await vi.waitFor(() => {
        const matches = Array.from(
          screen.container.querySelectorAll<HTMLElement>(testCase.selector),
        ).filter((el) => el.textContent?.includes(testCase.text));
        expect(matches.length).toBeGreaterThanOrEqual(1);
        const picked = matches.at(testCase.matchIndex);
        expect(picked).toBeDefined();
        return picked!;
      });
      selectMarkdownTextNode(target, testCase.text);
      const commentButton = await vi.waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[aria-label="Comment on selection"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });
      await userEvent.click(commentButton);
      await expect
        .element(screen.getByRole("textbox", { name: testCase.expectedLineLabel }))
        .toBeVisible();
      window.getSelection()?.removeAllRanges();
    }
  };

  it("resolves entities and simple footnotes to their true source lines without matching hidden link URLs", async () => {
    await assertMarkdownCommentCases([
      {
        contents: "[Read](https://example.com/ABC)\n\nA&#66;C",
        selector: "p",
        matchIndex: -1,
        text: "ABC",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "A &amp; B\n\nA & B",
        selector: "p",
        matchIndex: -1,
        text: "A & B",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "Intro[^1]\n\n[^1]: hello",
        selector: "section[data-footnotes] p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "Intro[^1] then [^2]\n\n[^2]: hello\n\n[^1]: hello",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "Intro[^1] then [^2]\n\n[^2]: hello\n\n[^1]: hello",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 1,
        text: "hello",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "hello[^1]\n\n[^1]: hello",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "hello[^1]\n\n[^1]: hello",
        selector: "p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "arr[0][1]\n\n[1]:",
        selector: "p",
        matchIndex: 0,
        text: "arr[0][1]",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "    A &amp; B",
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "  \tA &amp; B",
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "\\` and `A &amp; B`",
        selector: "code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "Intro[^a]\n\n<!--\n[^a]: hello\n-->\n\n[^a]: hello",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L7",
      },
      {
        contents: "Intro[^a]\n\n> [^a]: hello\n\n[^a]: hello",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "Intro[^a]\n\n[^a]: foo[^b]\n\n[^b]: other",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "foo",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "Intro[^a]\n\n[^a]: foo[^b]\n\n[^b]: other",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "other",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents:
          "Intro[^a]\n\n[^a]: <div>[^c]</div>\n\n    then[^b] and [^c]\n\n[^b]: same\n\n[^c]: same",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "same",
        expectedLineLabel: "Comment on lines L7",
      },
      {
        contents:
          "Intro[^a]\n\n[^a]: <div>[^c]</div>\n\n    then[^b] and [^c]\n\n[^b]: same\n\n[^c]: same",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 1,
        text: "same",
        expectedLineLabel: "Comment on lines L9",
      },
      {
        contents: "Intro[^a]\n\n- item\n\n    [^a]: hello\n\n[^a]: second",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L5",
      },
    ]);
  });

  it("resolves fenced blocks, multiline code spans, and nested containers to their true source lines", async () => {
    await assertMarkdownCommentCases([
      {
        contents: ">  \tA &amp; B",
        selector: "blockquote p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "Intro[^a]\n\n[^a]: \tA &amp; B",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "\\``A &amp; B`",
        selector: "code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "- item\n# heading\n\n    [^a]: same\n\n~~~txt [^a]: same\nfoo\n~~~",
        selector: "pre code",
        matchIndex: 0,
        text: "[^a]: same",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "Intro[^a]\n\n- ~~~\n  foo\n  ~~~\n\n- item\n\n    [^a]: hello\n\n[^a]: second",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L9",
      },
      {
        contents: "- ~~~\n  foo\n  ~~~\n\n      A &amp; B\n      A &amp;amp; B",
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "- - ~~~txt A &amp;amp; B\n    A &amp; B\n    ~~~",
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "- item\n* * *\n\n    [^a]: same",
        selector: "pre code",
        matchIndex: 0,
        text: "[^a]: same",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- item\n<!-- end -->\n\n    [^a]: same",
        selector: "pre code",
        matchIndex: 0,
        text: "[^a]: same",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- item\n> quote\n\n    [^a]: same",
        selector: "pre code",
        matchIndex: 0,
        text: "[^a]: same",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "[a `b\nc` **target**](https://example.com)\n\nb c target",
        selector: "a strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "[a `b\nc` **target**](https://example.com)\n\nb c target",
        selector: "a code",
        matchIndex: 0,
        text: "b c",
        expectedLineLabel: "Comment on lines L1 to L2",
      },
      {
        contents: "> `b\n>   c` **target**\n\nb c target",
        selector: "blockquote strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "> [a `b\n> ]c` **target**](https://example.com)\n\nb ]c target",
        selector: "a strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "- > `b\n  > c` **target**\n\nb c target",
        selector: "li strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "- > `b\n  > c` **target**\n\nb c target",
        selector: "li code",
        matchIndex: 0,
        text: "b c",
        expectedLineLabel: "Comment on lines L1 to L2",
      },
      {
        contents: "> a\n[x](url) `b\n> c` **target**\n\nb c target",
        selector: "blockquote strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '[1 <em\fx="]"> **target**</em>](url)',
        selector: "a strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: '> [a <span\n> title="]"> **target**</span>](url)',
        selector: "a strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '1. a\n2. > `b\n   > c` **target**\n\n> [r]: u "b c target"',
        selector: "li strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '1. a\n2. > `b\n   > c` **target**\n\n> [r]: u "b c target"',
        selector: "li code",
        matchIndex: 0,
        text: "b c",
        expectedLineLabel: "Comment on lines L2 to L3",
      },
      {
        contents: "- > - - > `b\n  >     > c`",
        selector: "li code",
        matchIndex: 0,
        text: "b c",
        expectedLineLabel: "Comment on lines L1 to L2",
      },
      {
        contents: '1. a\n2. > [a <span\n   > title="]"> **target**</span>](url)',
        selector: "a strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L3",
      },
    ]);
  });

  it("resolves hidden link definitions and interrupted list containers to their true source lines", async () => {
    await assertMarkdownCommentCases([
      {
        contents: "**target**\n\n> [a]: target",
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: '**target**\n\n[a]: url "foo\ntarget"',
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "**target**\n\n[^a b]: target",
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: '> - > `b\n>\t  > c` **target**\n\n> [r]: u "foo\nb c target"',
        selector: "li strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '> - > `b\n>\t  > c` **target**\n\n> [r]: u "foo\nb c target"',
        selector: "li code",
        matchIndex: 0,
        text: "b c",
        expectedLineLabel: "Comment on lines L1 to L2",
      },
      {
        contents: '**target**\n\n> [a]: url "foo\ntarget"',
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "**target**\n\n> [a\nb]: target",
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "**target**\n\n> [a]:\ntarget",
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: '**target**\n\n[a]: url\n    "target"',
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: '- > > [a]: u\n> "**1**"\n1. item',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '- > > [a]: u\n> "**target**"',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '- - > [a]: u\n  > "**1**"\n1. item',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '-\n  > [a]: u\n> "**1**"\n1. item',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '- x\n\n  > [a]: u\n> "**1**"\n1. item',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '> -\n>   > [a]: u\n> > "**1**"\n1. item',
        selector: "blockquote blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '> - x\n>\n>   > [a]: u\n> > "**1**"\n1. item',
        selector: "blockquote blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '- x\n# h\n  > [a]: u\n> "1"\n1',
        selector: "p",
        matchIndex: -1,
        text: "1",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '- - > - ~~~\n    >   ~~~\n    >   > [a]: u\n    > > "**1**"\n1. item',
        selector: "blockquote blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '- x\n-  # h\n   > [a]: u\n  > "**1**"\n1. item',
        selector: "blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '- x\n>\n  > [a]: u\n> "1"\n1',
        selector: "p",
        matchIndex: -1,
        text: "1",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '- > - x\n>\n>   > [a]: u\n> > "1"\n1',
        selector: "p",
        matchIndex: -1,
        text: "1",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '- > - x\n> -   y\n>     > [a]: u\n>   > "**1**"\n1. item',
        selector: "blockquote blockquote strong",
        matchIndex: 0,
        text: "1",
        expectedLineLabel: "Comment on lines L4",
      },
    ]);
  });

  it("resolves setext headings and HTML blocks followed by definitions or comments to their true source lines", async () => {
    await assertMarkdownCommentCases([
      {
        contents: 'Title\n===\n[a]: x "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: 'Title\n=\n[a]: x "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: 'Title\n--\n[a]: x "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '> Title\n> ===\n> [a]: x "A &amp; B"\n> A & B',
        selector: "blockquote p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '[a]: u\n===\n> [b]: v "A &amp; B"\n> A & B',
        selector: "blockquote p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '[a]: u\n===\n- [b]: v "A &amp; B"\n  A & B',
        selector: "li",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: '[a]: u\n===\n===\n[b]: v "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '> [a]: u\n> ===\n> ===\n> [b]: v "A &amp; B"\n> A & B',
        selector: "blockquote p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '- [a]: u\n  ===\n  ===\n  [b]: v "A &amp; B"\n  A & B',
        selector: "li",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '[a]: u\n===\n<pre>\nx\n</pre>\n[b]: v "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: -1,
        text: "A & B",
        expectedLineLabel: "Comment on lines L7",
      },
      {
        contents: '<?php\nx\n?>\n[b]: v "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '<![CDATA[\nx\n]]>\n[b]: v "A &amp; B"\nA & B',
        selector: "p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: '> <pre>\n> x\n> </pre>\n> [b]: v "A &amp; B"\n> A & B',
        selector: "blockquote p",
        matchIndex: 0,
        text: "A & B",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "> <!--\n> x\nvisible",
        selector: "p",
        matchIndex: 0,
        text: "visible",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '<script>\nconst s = "<!--";\n</script>\nvisible',
        selector: "p",
        matchIndex: 0,
        text: "visible",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "<pre>\n[^a]: visible\n</pre>\nnext",
        selector: "pre",
        matchIndex: 0,
        text: "[^a]: visible",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "[^a]: note\n<pre>\nx\n</pre>\nnext",
        selector: "p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "words <script>hi</script> end",
        selector: "p",
        matchIndex: 0,
        text: "words <script>hi</script> end",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "words <style>hi</style> and <textarea>yo</textarea> end",
        selector: "p",
        matchIndex: 0,
        text: "words <style>hi</style> and <textarea>yo</textarea> end",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "ref[^a]\n\n[^a]: note\n    <pre>example</pre>\nnext",
        selector: "p",
        matchIndex: -1,
        text: "next",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "> <!--\n> <b>visible</b>\nnext",
        selector: "blockquote b",
        matchIndex: 0,
        text: "visible",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '<script>\nconst s = "<!--";\nconst ok = a > b;\n</script>\nvisible',
        selector: "[data-markdown-find-row]",
        matchIndex: 0,
        text: "b;",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '<script>\nconst s = "<!--";\nconst ok = a > b;\n</script>\nvisible',
        selector: "p",
        matchIndex: -1,
        text: "visible",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: 'words <script data-pattern="\\d+\\.\\d+">hi</script> end',
        selector: "p",
        matchIndex: 0,
        text: 'words <script data-pattern="\\d+\\.\\d+">hi</script> end',
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "<script>\nconst a = /\\./;\n</script>\nend",
        selector: "[data-markdown-find-row]",
        matchIndex: 0,
        text: "const a = /\\./;",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "ref[^a]\n\n[^a]: note\n        extra\nnext",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "ref[^a]\n\n[^a]: note\n    ~~~\n    log\nnext",
        selector: "p",
        matchIndex: -1,
        text: "next",
        expectedLineLabel: "Comment on lines L6",
      },
      {
        contents: "ref[^a]\n\n[^a]: note\n    > # h\nnext",
        selector: "p",
        matchIndex: -1,
        text: "next",
        expectedLineLabel: "Comment on lines L5",
      },
    ]);
  });

  it("resolves nested footnotes, tabs, and inline HTML edge cases to their true source lines", async () => {
    await assertMarkdownCommentCases([
      {
        contents: "> <!--\n> x\nvisible\n\n~~~\n-->\n~~~",
        selector: "p",
        matchIndex: 0,
        text: "visible",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "ref[^a]\n\n[^a]: foo\tbar",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "foo\tbar",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "> <!--\nvisible -->",
        selector: "p",
        matchIndex: 0,
        text: "visible",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "ref[^a]\n\n[^a]: [x]: url\nnext",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "ref[^a]\n\n- > [^a]: [x]: url\n  > next",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- ref[^a]\n\n  > [^a]: [x]: url\n  > next\n> outside",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- ref[^a]\n\n  > [^a]: [x]: url\n  > next\n> outside",
        selector: "blockquote p",
        matchIndex: 0,
        text: "outside",
        expectedLineLabel: "Comment on lines L5",
      },
      {
        contents: "- x\n  > 10. ref[^a]\n  >\n  >     [^a]: next",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- > 10. ref[^a]\n  >\n  >     [^a]: [x]: url\n  >     next",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- > 111111. 1234567. ref[^a]\n  >\n  > " + " ".repeat(17) + "[^a]: first\nnext",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- > 1111111. 1234567. ref[^a]\n  >\n  > " + " ".repeat(18) + "[^a]: first\nnext",
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "next",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents:
          "1111. 1111. ref[^a]\n\n" +
          " ".repeat(12) +
          "[^a]: **first**\n" +
          " ".repeat(10) +
          "- `**`",
        selector: "section[data-footnotes] > ol > li code",
        matchIndex: 0,
        text: "**",
        expectedLineLabel: "Comment on lines L4",
      },
      {
        contents: "- `b\n    c` **target**\n\nb c target",
        selector: "li strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: "Intro[^a] **target**\n\n1 target\n\n[^a]: footnote",
        selector: "strong",
        matchIndex: 0,
        text: "target",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "[1 <n < 10](<https://example.com>)",
        selector: "a",
        matchIndex: 0,
        text: "1 <n < 10",
        expectedLineLabel: "Comment on lines L1",
      },
      {
        contents: "[![alt\nmore](image)hello](url)",
        selector: "a",
        matchIndex: 0,
        text: "hello",
        expectedLineLabel: "Comment on lines L2",
      },
      {
        contents: '<pre data-sourcepos="36-67"></pre>\n\n    A &amp; B\n    A &amp;amp; B',
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: "<!-->\n\n    A &amp; B\n    A &amp;amp; B",
        selector: "pre code",
        matchIndex: 0,
        text: "A &amp; B",
        expectedLineLabel: "Comment on lines L3",
      },
      {
        contents: '- item\n\n    [^a]: same\n\ntext[^a]\n\n<li data-sourcepos="0-22">text</li>',
        selector: "section[data-footnotes] > ol > li p",
        matchIndex: 0,
        text: "same",
        expectedLineLabel: "Comment on lines L3",
      },
    ]);
  });

  it("refuses cross-piece prose matches and ambiguous wide nested footnote selections", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };

    // Multi-piece unpositioned prose must still refuse instead of matching an earlier piece.
    const filler = Array.from(
      { length: 24 },
      (_, index) => `Filler paragraph ${index} ${"lorem ipsum dolor sit amet ".repeat(16)}`,
    ).join("\n\n");
    const multiPieceContents = `A & B\n\n- **Anchor**\n\n${filler}\n\nA &amp; B`;
    await using screen = await render(
      <div className="flex h-96 flex-col">
        {markdownPreview(false, { contents: multiPieceContents })}
      </div>,
    );
    const anchor = await vi.waitFor(() => {
      const strong = screen.container.querySelector("strong");
      expect(strong).not.toBeNull();
      return strong!;
    });
    await userEvent.dblClick(anchor);
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label="Comment on selection"]')).not.toBeNull();
    });

    const scrollContainer = screen.container.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(scrollContainer).not.toBeNull();
    scrollContainer!.scrollTop = scrollContainer!.scrollHeight;
    scrollContainer!.dispatchEvent(new Event("scroll"));
    const lastParagraph = await vi.waitFor(() => {
      const paragraphs = Array.from(screen.container.querySelectorAll<HTMLElement>("p")).filter(
        (paragraph) => paragraph.textContent?.trim() === "A & B",
      );
      expect(paragraphs.length).toBeGreaterThanOrEqual(1);
      const last = paragraphs.at(-1)!;
      const rowIndex = Number(
        last.closest<HTMLElement>("[data-markdown-find-row]")?.dataset.markdownFindRow ?? "-1",
      );
      expect(rowIndex).toBeGreaterThan(0);
      return last;
    });
    selectMarkdownTextNode(lastParagraph, "A & B");
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label="Comment on selection"]')).toBeNull();
    });
    window.getSelection()?.removeAllRanges();

    // Selecting `**` in a cumulative 18-column nested footnote refuses ambiguity rather than mislocating to L3.
    // Open the toolbar on an unambiguous token first so `toBeNull()` can only pass after `**` finishes resolving.
    const wideAmbiguousContents =
      "- > 1111111. 1234567. ref[^a]\n  >\n  > " + " ".repeat(18) + "[^a]: **first**\n`**`";
    await using wideScreen = await render(
      <div className="flex h-96 flex-col">
        {markdownPreview(false, { contents: wideAmbiguousContents })}
      </div>,
    );
    const strongTarget = await vi.waitFor(() => {
      const strong = wideScreen.container.querySelector<HTMLElement>(
        "section[data-footnotes] > ol > li strong",
      );
      expect(strong?.textContent).toBe("first");
      return strong!;
    });
    selectMarkdownTextNode(strongTarget, "first");
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label="Comment on selection"]')).not.toBeNull();
    });
    const codeTarget = await vi.waitFor(() => {
      const code = wideScreen.container.querySelector<HTMLElement>(
        "section[data-footnotes] > ol > li code",
      );
      expect(code?.textContent).toBe("**");
      return code!;
    });
    selectMarkdownTextNode(codeTarget, "**");
    await vi.waitFor(() => {
      expect(document.querySelector('[aria-label="Comment on selection"]')).toBeNull();
    });
    window.getSelection()?.removeAllRanges();
  });

  it("quotes a multi-line highlighted selection into the composer and opens comment form from the floating toolbar", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const quoteThread = {
      environmentId,
      threadId: ThreadId.make("quote-highlight-thread"),
    };
    const contents = [
      "const alpha = 1;",
      "const beta = 2;",
      "const gamma = 3;",
      "const delta = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/sample.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/sample.ts", { thread: quoteThread })}
      </div>,
    );

    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    await selectSourceLines(root, 1, "{ArrowDown}{ArrowDown}{ArrowRight}");
    const quoteButton = await vi.waitFor(() => {
      const toolbar = document.querySelector("[data-file-selection-toolbar]");
      expect(toolbar).not.toBeNull();
      const button = toolbar!.querySelector<HTMLButtonElement>(
        'button[aria-label="Quote selection in composer"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });

    await userEvent.click(quoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({
        filePath: "src/sample.ts",
        sectionId: "file:src/sample.ts",
        sectionTitle: "File excerpt",
        rangeLabel: "L1 to L3",
        text: "",
        fenceLanguage: "ts",
        diff: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;",
      });
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Highlight again and click Comment -> inline form exposes zero-note Quote action.
    // Start elsewhere so a fast second click cannot select a word as a double click.
    await selectSourceLines(root, 2, "{ArrowDown}{ArrowRight}");
    const commentButton = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '[data-file-selection-toolbar] button[aria-label="Comment on selection"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    await userEvent.click(commentButton);
    const inlineQuoteButton = await vi.waitFor(() => {
      const annotation = screen.container.querySelector("[data-diff-comment-annotation]");
      expect(annotation).not.toBeNull();
      const button = Array.from(annotation!.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Quote",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await userEvent.click(inlineQuoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(2);
      expect(comments[1]).toMatchObject({
        rangeLabel: "L1 to L2",
        sectionTitle: "File excerpt",
        text: "",
      });
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    });
  });

  it("shows a submitted comment inline again after the file view remounts", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const commentThread = { environmentId, threadId: ThreadId.make("comment-remount-thread") };
    const contents = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    state.file = {
      relativePath: "src/remount.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      commentThread,
      buildFileReviewComment({
        id: "remounted-comment",
        filePath: "src/remount.ts",
        startLine: 1,
        endLine: 2,
        text: "Rename these",
        contents,
      }),
    );

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/remount.ts", { thread: commentThread })}
      </div>,
    );

    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="2"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("[data-diff-comment-annotation]")?.textContent ?? "",
      ).toContain("Rename these"),
    );
  });

  it("keeps a file comment's full range through an edit inside it, undo and redo", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const thread = { environmentId, threadId: ThreadId.make("range-comment-edit-thread") };
    const original = [
      "const one = 1;",
      "const two = 2;",
      "const three = 3;",
      "const four = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/range.ts",
      contents: original,
      byteLength: original.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      thread,
      buildFileReviewComment({
        id: "range-comment",
        filePath: "src/range.ts",
        startLine: 2,
        endLine: 3,
        text: "Keep this range",
        contents: original,
      }),
    );

    await using screen = await render(filePreview("src/range.ts", { thread }));
    const editor = await vi.waitFor(() => {
      const content = screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
      expect(content?.textContent).toContain("const three = 3;");
      return content!;
    });
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="2"]')!);
    const savedComment = () =>
      useComposerDraftStore
        .getState()
        .getComposerDraft(thread)
        ?.reviewComments.find((entry) => entry.id === "range-comment");
    const quoted = "const two = 2;\nconst three = 3;";
    const grown = "const two = 2;\n\nconst three = 3;";
    const split = "const two = 2;\n\nconst\n three = 3;";
    const expectSaved = (rangeLabel: string, diff: string) =>
      vi.waitFor(() => expect(savedComment()).toMatchObject({ rangeLabel, diff }));
    const undo = "{ControlOrMeta>}z{/ControlOrMeta}";
    const redo = "{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}";

    await userEvent.keyboard("{End}{Enter}");
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard("{ArrowDown}{Home}{ArrowRight>5/}{Enter}");
    await expectSaved("L2 to L5", split);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L3", quoted);
    await userEvent.keyboard(redo);
    await expectSaved("L2 to L4", grown);
    await userEvent.keyboard(redo);
    await expectSaved("L2 to L5", split);

    await userEvent.keyboard("{End}{Delete}");
    await expectSaved("L2 to L5", `${split}const four = 4;`);
    await userEvent.keyboard(undo);
    await expectSaved("L2 to L5", split);

    // An open draft keeps its typed text when edits move it onto or delete another comment, or delete its own line.
    const shadow = screen.container.querySelector("diffs-container")!.shadowRoot!;
    await userEvent.click(shadow.querySelector<HTMLElement>('[data-column-number="6"]')!);
    await screen.getByRole("textbox", { name: "Comment on lines L6" }).fill("Not sent yet");
    const expectDraft = (line: string) =>
      expect
        .element(screen.getByRole("textbox", { name: `Comment on lines ${line}` }))
        .toHaveValue("Not sent yet");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="5"]')!);
    await userEvent.keyboard("{End}{Delete}");
    await expectDraft("L5");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="1"]')!);
    await userEvent.keyboard("{End}{Shift>}{ArrowDown>4/}{End}{/Shift}{Delete}");
    await expectDraft("L2");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await userEvent.click(editor.querySelector<HTMLElement>('[data-line="5"]')!);
    await userEvent.keyboard("{End}{Shift>}{ArrowDown}{End}{/Shift}{Delete}");
    await expectDraft("L5");
    await userEvent.keyboard(undo);
    await expectDraft("L6");
    await expectSaved("L2 to L5", split);
  });

  it.each([
    "before the file view opens",
    "after it opened on cached contents",
    "after the comment was submitted in this view",
  ])("keeps the code a comment quotes when the file changed %s", async (when) => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const thread = { environmentId, threadId: ThreadId.make(`stale-comment ${when}`) };
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const show = (contents: string) => {
      state.file = {
        relativePath: "src/stale.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/stale.ts", { thread })}
        </div>
      );
    };
    const submittedHere = when === "after the comment was submitted in this view";
    if (!submittedHere) {
      useComposerDraftStore.getState().addReviewComment(
        thread,
        buildFileReviewComment({
          id: "stale-comment",
          filePath: "src/stale.ts",
          startLine: 2,
          endLine: 2,
          text: "Rename this",
          contents: original,
        }),
      );
    }
    const changed = `// new a\n// new b\n${original}`;
    let quoted = "const two = 2;";
    const openedOnOriginal = when.startsWith("after");

    await using screen = await render(show(openedOnOriginal ? original : changed));
    const annotation = () => screen.container.querySelector("[data-diff-comment-annotation]");
    const reviewComment = () =>
      useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0];
    const typeOnLine = async (line: number, key: string, loaded: string) => {
      const editor = await vi.waitFor(() => {
        const content = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
        expect(content?.textContent).toContain(loaded);
        return content!;
      });
      await userEvent.click(editor.querySelector<HTMLElement>(`[data-line="${line}"]`)!);
      await userEvent.keyboard(key);
      await vi.waitFor(() => expect(state.optimistic?.contents).toContain(key));
    };
    if (submittedHere) {
      const lineTwo = await vi.waitFor(() => {
        const cell = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-column-number="2"]');
        expect(cell).toBeTruthy();
        return cell!;
      });
      await userEvent.click(lineTwo);
      await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Rename this");
      await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));

      // The composer is empty from sending until the send fails; the file changes meanwhile.
      const sent = await vi.waitFor(() => {
        expect(reviewComment()).toBeDefined();
        return reviewComment()!;
      });
      useComposerDraftStore.getState().removeReviewComment(thread, sent.id);
      await screen.rerender(show(original.replace("one", "uno")));
      await typeOnLine(2, "Q", "uno");
      useComposerDraftStore.getState().addReviewComment(thread, sent);
      await typeOnLine(3, "Z", "uno");
      quoted = state.optimistic!.contents.split("\n")[1]!;
      expect(quoted).toContain("Q");
      expect(reviewComment()?.diff).toBe(quoted);
      state.optimistic = null;
    }
    if (openedOnOriginal) {
      await vi.waitFor(() => expect(annotation()?.textContent).toContain("Rename this"));
      await screen.rerender(show(changed));
    }
    await typeOnLine(1, "x", "// new b");

    expect(reviewComment()?.diff).toBe(quoted);
    expect(reviewComment()?.startIndex).toBe(1);
    expect(annotation()).toBeNull();
  });

  it("dismisses the floating toolbar on Escape and when the file reloads from disk", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const dismissThread = {
      environmentId,
      threadId: ThreadId.make("quote-dismiss-thread"),
    };
    const renderFile = (contents: string) => {
      state.file = {
        relativePath: "src/dismiss.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div className="flex h-[500px] w-[800px] flex-col">
          {filePreview("src/dismiss.ts", { thread: dismissThread })}
        </div>
      );
    };

    await using screen = await render(renderFile("const one = 1;\nconst two = 2;\n"));
    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    await selectSourceLines(root, 1, "{ArrowDown}{ArrowRight}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Start elsewhere so a fast second click cannot select a word as a double click.
    await selectSourceLines(root, 2, "{ArrowDown}{ArrowRight}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await screen.rerender(renderFile("const one = 10;\nconst two = 20;\n"));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );
  });

  it("hides the file tree layout toggle when no file is previewed and toggles layout when previewing", async () => {
    using _state = setup();
    __resetClientSettingsPersistenceForTests();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    try {
      await using screen = await render(
        <div className="flex h-[500px] w-[800px] flex-col">{filePreview(null)}</div>,
      );
      expect(screen.container.querySelector("[data-file-tree-layout]")).toBeNull();
      expect(
        Array.from(screen.container.querySelectorAll("button")).find(
          (button) => button.textContent === "Toggle file tree layout",
        ),
      ).toBeUndefined();

      state.file = {
        relativePath: "server.ts",
        contents: "export const ok = true;\n",
        byteLength: 24,
        truncated: false,
      };
      await screen.rerender(
        <div className="flex h-[500px] w-[800px] flex-col">{filePreview("server.ts")}</div>,
      );
      await vi.waitFor(() =>
        expect(
          screen.container
            .querySelector("[data-file-tree-layout]")
            ?.getAttribute("data-file-tree-layout"),
        ).toBe("vertical"),
      );

      await screen.getByRole("button", { name: "Toggle file tree layout" }).click();
      await vi.waitFor(() =>
        expect(
          screen.container
            .querySelector("[data-file-tree-layout]")
            ?.getAttribute("data-file-tree-layout"),
        ).toBe("horizontal"),
      );
    } finally {
      __resetClientSettingsPersistenceForTests();
    }
  });
});

it("saves every file selected in the explorer and carries on past one that fails", async () => {
  using _settings = setup();
  localStorage.setItem("t3code.fileExplorerOpen", "true");
  state.file = { relativePath: "a.txt", contents: "a\n", byteLength: 2, truncated: false };
  await using screen = await render(filePreview("a.txt"));
  const realFetch = globalThis.fetch;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith("http://environment.test/api/assets/")) return realFetch(input, init);
    return url.endsWith("/a.txt") ? new Response(null, { status: 404 }) : new Response("x");
  });
  const saved: string[] = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });

  await expect.element(screen.getByRole("button", { name: "Download saved file" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Select three files" }));
  const save = screen.getByRole("button", { name: "Save 3 files" });
  await userEvent.dblClick(save);
  await vi.waitFor(() => expect(saved).toContain("c.txt"));
  await expect.element(save).not.toHaveAttribute("aria-disabled");
  // The second click lands while the first batch is still saving.
  expect(saved).toEqual(["b.txt", "c.txt"]);
});
