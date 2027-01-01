import { RegistryContext } from "@effect/atom-react";
import {
  PullRequestOperationError,
  SourceControlProviderKind,
  type PullRequestDetail,
  type PullRequestDiffResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ detail: vi.fn(), diff: vi.fn(), open: vi.fn() }));
vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: { detail: mocks.detail, diff: mocks.diff },
}));
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({ uiLanguage: "en" })) };
});
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({ default: { View: () => null } }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => {} }) }));
vi.mock("@legendapp/list/reanimated", () => ({
  AnimatedLegendList: (props: {
    ListHeaderComponent: ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <>
      {props.ListHeaderComponent}
      {props.ListFooterComponent}
    </>
  ),
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../components/ui/Menu", () => ({ Menu: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({ RowPressable: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenWebLink: mocks.open }));
vi.mock("../diffs/useDiffColorOverrides", () => ({ useDiffColorOverrides: () => null }));
vi.mock("@tabler/icons-react-native/IconAlertTriangle", () => ({ default: () => null }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("./pullRequestAnimations", () => ({
  PR_ROW_ENTER: undefined,
  PR_ROW_EXIT: undefined,
  PR_ROW_LAYOUT: undefined,
}));
vi.mock("./usePullRequestFileFilter", () => ({
  usePullRequestFileFilter: (parsed: unknown) => ({ parsed, hiddenCount: 0 }),
}));
vi.mock("./usePullRequestFilesViewed", () => ({
  usePullRequestFilesViewed: (_params: unknown, pr: unknown) => {
    if (pr !== null) throw new Error("Commit diffs must not inherit PR-wide viewed state");
    return { supported: false, isViewed: () => false };
  },
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- adding the ../diffs/useDiffColorOverrides mock (PR #887) puts this legacy mocked harness one call over its maxOccurrences cap.
vi.mock("../diffs/useDiffColorOverrides", () => ({ useDiffColorOverrides: () => null }));

import { PullRequestFilesSheet } from "./PullRequestFiles";

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.open.mockClear();
  const registry = AtomRegistry.make();
  const detail = Atom.make<
    AsyncResult.AsyncResult<Pick<PullRequestDetail, "provider" | "url" | "changedFiles">>
  >(AsyncResult.initial());
  const requests: { reject: (error: Error) => void }[] = [];
  const diff = Atom.make(
    Effect.tryPromise({
      try: () =>
        new Promise<PullRequestDiffResult>((_resolve, reject) => {
          requests.push({ reject });
        }),
      catch: (cause) =>
        new PullRequestOperationError({
          operation: "diff",
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    }),
  ).pipe(Atom.keepAlive);
  mocks.detail.mockReturnValue(detail);
  mocks.diff.mockReturnValue(diff);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <PullRequestFilesSheet
          route={{
            params: {
              environmentId: "environment",
              projectId: "project",
              repository: "group/repo",
              number: 1,
              commit: "abc1234",
            },
          }}
        />
      </RegistryContext.Provider>,
    ),
  );
  return {
    container,
    loadDetail() {
      act(() =>
        registry.set(
          detail,
          AsyncResult.success({
            provider: SourceControlProviderKind.make("gitlab"),
            url: "https://gitlab.example.com/group/repo/-/merge_requests/1",
            changedFiles: 42,
          }),
        ),
      );
    },
    async fail(message: string) {
      await act(async () => requests.at(-1)!.reject(new Error(message)));
    },
    press(label: string) {
      const button = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === label,
      );
      expect(button).toBeDefined();
      act(() => button!.click());
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it("uses the loaded provider and URL for a directly opened commit's failed diff", async () => {
  using screen = setup();
  await screen.fail("Too many requests");
  screen.loadDetail();
  expect(screen.container.textContent).toContain("GitLab rate limit reached");
  expect(screen.container.textContent).not.toContain("GitHub");
  screen.press("Open browser");
  expect(mocks.open).toHaveBeenCalledWith(
    "https://gitlab.example.com/group/repo/-/merge_requests/1",
    "pull-request",
  );
});

it("preserves session recovery instructions when a retry fails with a different error", async () => {
  using screen = setup();
  screen.loadDetail();
  await screen.fail("Too many requests");
  screen.press("Try again");
  const message =
    "This environment session is no longer valid (invalid_credential). Refresh the page or quit and reopen T3 Code.";
  await screen.fail(message);
  expect(screen.container.textContent).toContain(message);
  expect(screen.container.textContent).not.toContain("rate limit reached");
});
